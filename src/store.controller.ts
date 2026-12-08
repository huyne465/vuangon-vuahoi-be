import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { AuthGuard } from './auth.js';
import { ApiError } from './common/api-error.js';
import { vnDate } from './common/vn-time.js';
import type { ReservationStatus } from './generated/prisma/enums.js';
import { refundPaid } from './ledger.js';
import { PrismaService } from './prisma.service.js';
import { storeBalance } from './payouts.js';
import { parseRange } from './settlements.js';
import { parseStoreCancel } from './store-cancel.js';
import { OwnerOnly, StoreAccessGuard, type StoreRequest } from './store-access.js';

@Controller('store/:storeId')
@UseGuards(AuthGuard, StoreAccessGuard)
@ApiBearerAuth()
export class StoreController {
  constructor(private readonly prisma: PrismaService) {}

  /** The store card for its members, with the caller's role. */
  @Get()
  async one(@Param('storeId') storeId: string, @Req() req: StoreRequest) {
    const s = await this.prisma.store.findUnique({ where: { id: storeId } });
    if (!s) throw new ApiError(404, 'NOT_FOUND', 'store not found');
    return {
      id: s.id,
      slug: s.slug,
      name: s.name,
      address: s.address,
      district: s.district,
      status: s.status,
      role: req.storeRole,
    };
  }

  /**
   * The store's tickets for one Vietnam service date (default today), with a summary.
   * ponytail: at most 500 rows and the summary counts those rows; a store with more tickets a day needs a SQL aggregate.
   */
  @Get('reservations')
  async reservations(@Param('storeId') storeId: string, @Query('date') date?: unknown) {
    const day = date === undefined ? vnDate() : date;
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !vnDateValid(day)) throw new ApiError(400, 'BAD_REQUEST', 'date must be YYYY-MM-DD');
    const rows = await this.prisma.reservation.findMany({
      // Unpaid holds are not the store's orders yet; lapsed holds and late payments being refunded never were.
      where: {
        serviceDate: new Date(`${day}T00:00:00Z`),
        listing: { template: { storeId } },
        status: { notIn: ['pending_payment', 'expired', 'refund_due', 'refunded'] },
      },
      include: { listing: { include: { template: true } } },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    // No foreign key to profiles; one lookup for all buyers.
    const profiles = await this.prisma.profile.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } } });
    const byId = new Map(profiles.map((p) => [p.id, p]));
    const rank: Record<ReservationStatus, number> = {
      reserved: 0,
      picked_up: 1,
      no_show: 2,
      cancelled: 3,
      pending_payment: 4, // filtered out above
      expired: 5, // filtered out above
      refund_due: 6, // filtered out above
      refunded: 7, // filtered out above
    };
    const time = (d: Date | null) => d?.getTime() ?? 0;
    rows.sort(
      (a, b) =>
        rank[a.status] - rank[b.status] ||
        (a.status === 'reserved'
          ? time(a.listing.pickupStart) - time(b.listing.pickupStart) || time(a.createdAt) - time(b.createdAt)
          : a.status === 'picked_up'
            ? time(b.pickedUpAt) - time(a.pickedUpAt)
            : time(b.createdAt) - time(a.createdAt)),
    );
    const summary = {
      toCollect: { tickets: 0, bags: 0, amountVnd: 0 },
      pickedUp: { tickets: 0, bags: 0, amountVnd: 0 },
      noShow: { tickets: 0, bags: 0 },
      cancelled: { tickets: 0 },
    };
    for (const r of rows) {
      if (r.status === 'reserved') {
        summary.toCollect.tickets++;
        summary.toCollect.bags += r.quantity;
        if (r.paymentMethod === 'cash') summary.toCollect.amountVnd += r.quantity * r.unitPrice; // online tickets are already paid
      } else if (r.status === 'picked_up') {
        const n = r.pickedUpQuantity ?? r.quantity;
        summary.pickedUp.tickets++;
        summary.pickedUp.bags += n;
        summary.pickedUp.amountVnd += n * r.unitPrice;
      } else if (r.status === 'no_show') {
        summary.noShow.tickets++;
        summary.noShow.bags += r.quantity;
      } else summary.cancelled.tickets++;
    }
    return {
      date: day,
      summary,
      items: rows.map((r) => ({
        id: r.id,
        code: r.code,
        status: r.status,
        quantity: r.quantity,
        pickedUpQuantity: r.pickedUpQuantity,
        unitPrice: r.unitPrice,
        totalPrice: r.unitPrice * r.quantity,
        paymentMethod: r.paymentMethod,
        bagName: r.listing.template.name,
        buyer: { fullName: byId.get(r.userId)?.fullName ?? null, phone: byId.get(r.userId)?.phone ?? null },
        pickupStart: r.listing.pickupStart.toISOString(),
        pickupEnd: r.listing.pickupEnd.toISOString(),
        createdAt: r.createdAt.toISOString(),
        pickedUpAt: r.pickedUpAt?.toISOString() ?? null,
        cancelledAt: r.cancelledAt?.toISOString() ?? null,
        cancelledBy: r.cancelledBy,
        cancelReason: r.cancelReason,
      })),
    };
  }

  /**
   * Owners only. The store cancels a `reserved` ticket that is not picked up yet: `sold_out` / `closed` (the bags
   * are not put back on sale) or `other` (they are). A ticket paid online is refunded by the refund job, and the
   * buyer gets an email. Repeating the call returns the same cancelled ticket.
   */
  @Post('reservations/:id/cancel')
  @OwnerOnly()
  @HttpCode(200)
  async cancelOrder(@Param('storeId') storeId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { reason, note } = parseStoreCancel(body);
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const flipped = await tx.reservation.updateMany({
        where: { id, status: 'reserved', listing: { template: { storeId } } },
        data: { status: 'cancelled', cancelledAt: now, cancelledBy: 'store', cancelReason: reason, cancelNote: note },
      });
      const t = await tx.reservation.findFirst({ where: { id, listing: { template: { storeId } } } });
      if (!t) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket');
      if (flipped.count) {
        if (reason === 'other')
          await tx.bagListing.update({ where: { id: t.listingId }, data: { quantityLeft: { increment: t.quantity } } });
        await refundPaid(tx, [t.id]);
      } else if (t.status !== 'cancelled' || t.cancelledBy !== 'store')
        throw new ApiError(409, 'CANCEL_NOT_ALLOWED', 'only a ticket that is not picked up yet can be cancelled by the store');
      return {
        id: t.id,
        code: t.code,
        status: 'cancelled',
        cancelledAt: (flipped.count ? now : t.cancelledAt)!.toISOString(),
        cancelledBy: 'store',
        cancelReason: flipped.count ? reason : t.cancelReason,
      };
    });
  }

  /**
   * Owners only. Sales in a date range (tickets picked up, by service date, whatever the payment method) and the
   * store's online balance (from the ledger: owed for online-paid tickets, paid out, available after 7 days).
   */
  @Get('revenue')
  @OwnerOnly()
  async revenue(@Param('storeId') storeId: string, @Query() query: Record<string, unknown>) {
    const { from, to } = parseRange(query);
    const [sales] = await this.prisma.$queryRaw<{ tickets: bigint; bags: bigint; gross: bigint }[]>`
      SELECT count(*) AS tickets, coalesce(sum(r.picked_up_quantity), 0) AS bags,
             coalesce(sum(r.unit_price * r.picked_up_quantity), 0) AS gross
      FROM reservations r
      JOIN bag_listings l ON l.id = r.listing_id
      JOIN bag_templates t ON t.id = l.template_id
      WHERE t.store_id = ${storeId}::uuid AND r.status = 'picked_up'
        AND r.service_date BETWEEN ${from}::date AND ${to}::date`;
    const store = await this.prisma.store.findUniqueOrThrow({ where: { id: storeId }, select: { commissionBps: true } });
    return {
      from,
      to,
      sales: { tickets: Number(sales!.tickets), bags: Number(sales!.bags), grossVnd: Number(sales!.gross) },
      commissionBps: store.commissionBps,
      online: await storeBalance(this.prisma, storeId),
    };
  }
}

/** Rejects 2026-02-31 and the like. */
function vnDateValid(d: string) {
  return new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
}
