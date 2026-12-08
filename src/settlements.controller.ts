import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AdminGuard } from './admin.controller.js';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { ApiError } from './common/api-error.js';
import { Prisma } from './generated/prisma/client.js';
import { PrismaService } from './prisma.service.js';
import { commissionOf, parseRange, parseSettle, parseUuid } from './settlements.js';

interface SettlementRow {
  id: string;
  store_id: string;
  period_from: string;
  period_to: string;
  tickets: number;
  bags: number;
  collected_vnd: number;
  commission_bps: number;
  commission_vnd: number;
  note: string | null;
  created_at: Date;
  created_by: string;
}

const dto = (r: SettlementRow) => ({
  id: r.id,
  storeId: r.store_id,
  periodFrom: r.period_from,
  periodTo: r.period_to,
  tickets: r.tickets,
  bags: r.bags,
  collectedVnd: r.collected_vnd,
  commissionBps: r.commission_bps,
  commissionVnd: r.commission_vnd,
  note: r.note,
  createdAt: r.created_at,
  createdBy: r.created_by,
});

const COLS = Prisma.raw(
  `id, store_id, period_from::text AS period_from, period_to::text AS period_to, tickets, bags, collected_vnd,
   commission_bps, commission_vnd, note, created_at, created_by`,
);

/** Reconciliation (doi soat) for pay-at-store: what each store collected in cash and the commission owed. */
@Controller('admin')
@UseGuards(AuthGuard, AdminGuard)
@ApiBearerAuth()
@ApiTags('admin')
export class SettlementsController {
  constructor(private readonly prisma: PrismaService) {}

  /** Per store with picked-up or no-show tickets in the range (service dates, inclusive). Money is whole VND. */
  @Get('reconciliation')
  @ApiQuery({ name: 'from', required: false, description: 'YYYY-MM-DD, default first day of this month (Vietnam)' })
  @ApiQuery({ name: 'to', required: false, description: 'YYYY-MM-DD, default today; range at most 92 days' })
  @ApiQuery({ name: 'storeId', required: false })
  async reconciliation(@Query() raw: Record<string, unknown>) {
    const { from, to } = parseRange(raw);
    const storeId = raw.storeId === undefined || raw.storeId === '' ? null : parseUuid(raw.storeId, 'storeId');
    const rows = await this.prisma.$queryRaw<
      { id: string; name: string; commission_bps: number; pu_t: number; pu_b: number; pu_v: number; un_t: number; un_b: number; un_v: number; ns_t: number; ns_b: number }[]
    >`
      SELECT s.id, s.name, s.commission_bps,
        (count(*) FILTER (WHERE r.status = 'picked_up'))::int AS pu_t,
        coalesce(sum(r.picked_up_quantity) FILTER (WHERE r.status = 'picked_up'), 0)::int AS pu_b,
        coalesce(sum(r.unit_price * r.picked_up_quantity) FILTER (WHERE r.status = 'picked_up'), 0)::int AS pu_v,
        (count(*) FILTER (WHERE r.status = 'picked_up' AND r.settlement_id IS NULL))::int AS un_t,
        coalesce(sum(r.picked_up_quantity) FILTER (WHERE r.status = 'picked_up' AND r.settlement_id IS NULL), 0)::int AS un_b,
        coalesce(sum(r.unit_price * r.picked_up_quantity) FILTER (WHERE r.status = 'picked_up' AND r.settlement_id IS NULL), 0)::int AS un_v,
        (count(*) FILTER (WHERE r.status = 'no_show'))::int AS ns_t,
        coalesce(sum(r.quantity) FILTER (WHERE r.status = 'no_show'), 0)::int AS ns_b
      FROM reservations r
      JOIN bag_listings l ON l.id = r.listing_id
      JOIN bag_templates t ON t.id = l.template_id
      JOIN stores s ON s.id = t.store_id
      WHERE r.status IN ('picked_up', 'no_show') AND r.payment_method = 'cash' AND r.service_date BETWEEN ${from}::date AND ${to}::date
        AND (${storeId}::uuid IS NULL OR s.id = ${storeId}::uuid)
      GROUP BY s.id
      ORDER BY s.name, s.id`;
    return {
      from,
      to,
      items: rows.map((r) => ({
        store: { id: r.id, name: r.name, commissionBps: r.commission_bps },
        pickedUp: { tickets: r.pu_t, bags: r.pu_b, collectedVnd: r.pu_v },
        unsettled: { tickets: r.un_t, bags: r.un_b, collectedVnd: r.un_v, commissionVnd: commissionOf(r.un_v, r.commission_bps) },
        noShows: { tickets: r.ns_t, bags: r.ns_b },
      })),
    };
  }

  /**
   * Settles every unsettled picked-up ticket of the store in the range. Race-free: the settlement row is inserted
   * first, then one conditional UPDATE claims the tickets. A concurrent settle blocks on the same rows, re-checks
   * `settlement_id IS NULL` after the first commits, claims nothing and rolls back, so no empty settlement is left.
   */
  @Post('stores/:id/settlements')
  async settle(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: AuthUser) {
    const { from, to, note } = parseSettle(body);
    const store = await this.prisma.store.findUnique({ where: { id }, select: { commissionBps: true } });
    if (!store) throw new ApiError(404, 'NOT_FOUND', 'store not found');
    return this.prisma.$transaction(async (tx) => {
      const [s] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO store_settlements (store_id, period_from, period_to, tickets, bags, collected_vnd, commission_bps, commission_vnd, note, created_by)
        VALUES (${id}::uuid, ${from}::date, ${to}::date, 0, 0, 0, ${store.commissionBps}, 0, ${note}, ${user.id}::uuid)
        RETURNING id`;
      const [t] = await tx.$queryRaw<{ tickets: number; bags: number; collected: number }[]>`
        WITH claimed AS (
          UPDATE reservations r SET settlement_id = ${s.id}::uuid
          FROM bag_listings l JOIN bag_templates bt ON bt.id = l.template_id
          WHERE l.id = r.listing_id AND bt.store_id = ${id}::uuid
            AND r.status = 'picked_up' AND r.payment_method = 'cash' AND r.settlement_id IS NULL
            AND r.service_date BETWEEN ${from}::date AND ${to}::date
          RETURNING r.picked_up_quantity, r.unit_price)
        SELECT count(*)::int AS tickets, coalesce(sum(picked_up_quantity), 0)::int AS bags,
               coalesce(sum(unit_price * picked_up_quantity), 0)::int AS collected
        FROM claimed`;
      if (!t.tickets) throw new ApiError(409, 'NOTHING_TO_SETTLE', 'no unsettled picked-up tickets in this range');
      const [row] = await tx.$queryRaw<SettlementRow[]>`
        UPDATE store_settlements SET tickets = ${t.tickets}, bags = ${t.bags}, collected_vnd = ${t.collected},
               commission_vnd = ${commissionOf(t.collected, store.commissionBps)}
        WHERE id = ${s.id}::uuid
        RETURNING ${COLS}`;
      return dto(row);
    });
  }

  @Get('stores/:id/settlements')
  async list(@Param('id', ParseUUIDPipe) id: string) {
    if (!(await this.prisma.store.findUnique({ where: { id }, select: { id: true } }))) throw new ApiError(404, 'NOT_FOUND', 'store not found');
    const rows = await this.prisma.$queryRaw<SettlementRow[]>`
      SELECT ${COLS} FROM store_settlements WHERE store_id = ${id}::uuid ORDER BY created_at DESC, id DESC`;
    return { items: rows.map(dto) };
  }

  @Get('settlements/:id')
  async one(@Param('id', ParseUUIDPipe) id: string) {
    const [row] = await this.prisma.$queryRaw<SettlementRow[]>`SELECT ${COLS} FROM store_settlements WHERE id = ${id}::uuid`;
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'settlement not found');
    const tickets = await this.prisma.$queryRaw<{ code: string; service_date: string; bag_name: string; picked_up_quantity: number; collected: number }[]>`
      SELECT r.code, r.service_date::text AS service_date, bt.name AS bag_name, r.picked_up_quantity,
             r.unit_price * r.picked_up_quantity AS collected
      FROM reservations r
      JOIN bag_listings l ON l.id = r.listing_id
      JOIN bag_templates bt ON bt.id = l.template_id
      WHERE r.settlement_id = ${id}::uuid
      ORDER BY r.service_date, r.code`;
    return {
      ...dto(row),
      items: tickets.map((t) => ({
        code: t.code,
        serviceDate: t.service_date,
        bagName: t.bag_name,
        pickedUpQuantity: t.picked_up_quantity,
        collectedVnd: t.collected,
      })),
    };
  }
}
