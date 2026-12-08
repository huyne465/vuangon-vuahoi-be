import {
  Body,
  CanActivate,
  Controller,
  Delete,
  ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AuthGuard, type AuthUser } from './auth.js';
import {
  encodeCursor,
  parseDate,
  parseMember,
  parseReservationQuery,
  parseStoreCreate,
  parseStorePatch,
  parseStoreQuery,
} from './admin.js';
import { fold } from './catalog.js';
import { ApiError } from './common/api-error.js';
import { vnDate } from './common/vn-time.js';
import { Prisma, type Store } from './generated/prisma/client.js';
import { PrismaService } from './prisma.service.js';

/**
 * Use after AuthGuard on every `/admin/...` route. `is_admin` is read from `profiles` on each request, never from the
 * token. Not an admin: 403 FORBIDDEN. Admin whose session did not pass MFA: 403 MFA_REQUIRED (the client steps up).
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const user = ctx.switchToHttp().getRequest<Request & { user: AuthUser }>().user;
    const profile = await this.prisma.profile.findUnique({ where: { id: user.id }, select: { isAdmin: true } });
    if (!profile?.isAdmin) throw new ApiError(403, 'FORBIDDEN', 'admin only');
    if (user.aal !== 'aal2') throw new ApiError(403, 'MFA_REQUIRED', 'multi-factor sign-in required');
    return true;
  }
}

const storeDto = (s: Store) => ({
  id: s.id,
  slug: s.slug,
  name: s.name,
  category: s.category,
  description: s.description,
  address: s.address,
  district: s.district,
  lat: s.lat,
  lng: s.lng,
  status: s.status,
  commissionBps: s.commissionBps,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

interface ReservationRow {
  id: string;
  code: string;
  status: string;
  quantity: number;
  unit_price: number;
  payment_method: string;
  pickup_start: Date;
  pickup_end: Date;
  created_at: Date;
  created_at_text: string;
  cancelled_at: Date | null;
  store_id: string;
  store_name: string;
  bag_name: string;
  full_name: string | null;
  phone: string | null;
}

@Controller('admin')
@UseGuards(AuthGuard, AdminGuard)
@ApiBearerAuth()
@ApiTags('admin')
export class AdminController {
  constructor(private readonly prisma: PrismaService) {}

  private async store(id: string) {
    const s = await this.prisma.store.findUnique({ where: { id } });
    if (!s) throw new ApiError(404, 'NOT_FOUND', 'store not found');
    return s;
  }

  // ponytail: filters by name/slug in memory (accent-insensitive); a platform has tens to hundreds of stores.
  @Get('stores')
  @ApiQuery({ name: 'q', required: false, description: 'Name or slug; accents optional' })
  @ApiQuery({ name: 'status', required: false, enum: ['DRAFT', 'ACTIVE', 'INACTIVE'] })
  async stores(@Query() raw: Record<string, unknown>) {
    const { q, status } = parseStoreQuery(raw);
    const rows = await this.prisma.store.findMany({ where: { status }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    const needle = q ? fold(q) : '';
    return { items: rows.filter((s) => !needle || fold(`${s.name} ${s.slug}`).includes(needle)).map(storeDto) };
  }

  @Post('stores')
  async create(@Body() body: unknown) {
    const data = parseStoreCreate(body);
    try {
      return storeDto(await this.prisma.store.create({ data: { ...data, status: 'DRAFT' } }));
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ApiError(409, 'STORE_SLUG_CONFLICT', 'slug is already taken');
      throw e;
    }
  }

  @Get('stores/:id')
  async one(@Param('id', ParseUUIDPipe) id: string) {
    return storeDto(await this.store(id));
  }

  @Patch('stores/:id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const data = parseStorePatch(body);
    await this.store(id);
    return storeDto(await this.prisma.store.update({ where: { id }, data }));
  }

  @Get('stores/:id/members')
  async members(@Param('id', ParseUUIDPipe) id: string) {
    await this.store(id);
    return { items: await this.memberList(id) };
  }

  private async memberList(storeId: string) {
    // auth.users belongs to Supabase: no Prisma model, so the email comes from raw SQL.
    const rows = await this.prisma.$queryRaw<{ user_id: string; role: string; created_at: Date; email: string | null; full_name: string | null }[]>`
      SELECT m.user_id, m.role::text AS role, m.created_at, u.email, p.full_name
      FROM store_members m
      LEFT JOIN auth.users u ON u.id = m.user_id
      LEFT JOIN profiles p ON p.id = m.user_id
      WHERE m.store_id = ${storeId}::uuid
      ORDER BY m.created_at, m.user_id`;
    return rows.map((r) => ({ userId: r.user_id, role: r.role, email: r.email, fullName: r.full_name, createdAt: r.created_at }));
  }

  /** Adds the user with this email to the store, or changes their role. The user must already have signed up. */
  @Put('stores/:id/members')
  async putMember(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { email, role } = parseMember(body);
    await this.store(id);
    const [user] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM auth.users WHERE lower(email) = lower(${email}) LIMIT 1`;
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'no user with this email');
    const m = await this.prisma.storeMember.upsert({
      where: { storeId_userId: { storeId: id, userId: user.id } },
      create: { storeId: id, userId: user.id, role },
      update: { role },
    });
    return { userId: m.userId, role: m.role, email, createdAt: m.createdAt };
  }

  @Delete('stores/:id/members/:userId')
  @HttpCode(204)
  async removeMember(@Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string) {
    const { count } = await this.prisma.storeMember.deleteMany({ where: { storeId: id, userId } });
    if (!count) throw new ApiError(404, 'NOT_FOUND', 'member not found');
  }

  /** Newest first. `date` is the bag's service date. Pass `nextCursor` back as `cursor` for the next page. */
  @Get('reservations')
  @ApiQuery({ name: 'date', required: false, description: 'Service date, YYYY-MM-DD' })
  @ApiQuery({ name: 'storeId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['reserved', 'picked_up', 'cancelled', 'no_show', 'pending_payment', 'expired', 'refund_due', 'refunded'] })
  @ApiQuery({ name: 'code', required: false })
  @ApiQuery({ name: 'limit', required: false, description: '1-100, default 50' })
  @ApiQuery({ name: 'cursor', required: false })
  async reservations(@Query() raw: Record<string, unknown>) {
    const q = parseReservationQuery(raw);
    const where = [Prisma.sql`TRUE`];
    if (q.date) where.push(Prisma.sql`r.service_date = ${q.date}::date`);
    if (q.storeId) where.push(Prisma.sql`t.store_id = ${q.storeId}::uuid`);
    if (q.status) where.push(Prisma.sql`r.status = ${q.status}::"ReservationStatus"`);
    if (q.code) where.push(Prisma.sql`r.code = ${q.code}`);
    if (q.cursor) where.push(Prisma.sql`(r.created_at, r.id) < (${q.cursor.at}::timestamptz, ${q.cursor.id}::uuid)`);
    const rows = await this.prisma.$queryRaw<ReservationRow[]>`
      SELECT r.id, r.code, r.status::text AS status, r.quantity, r.unit_price, r.payment_method, l.pickup_start, l.pickup_end,
             r.created_at, r.created_at::text AS created_at_text, r.cancelled_at,
             s.id AS store_id, s.name AS store_name, t.name AS bag_name, p.full_name, p.phone
      FROM reservations r
      JOIN bag_listings l ON l.id = r.listing_id
      JOIN bag_templates t ON t.id = l.template_id
      JOIN stores s ON s.id = t.store_id
      LEFT JOIN profiles p ON p.id = r.user_id
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        code: r.code,
        status: r.status,
        quantity: r.quantity,
        unitPrice: r.unit_price,
        paymentMethod: r.payment_method,
        total: r.unit_price * r.quantity,
        pickupStart: r.pickup_start,
        pickupEnd: r.pickup_end,
        createdAt: r.created_at,
        cancelledAt: r.cancelled_at,
        store: { id: r.store_id, name: r.store_name },
        bagName: r.bag_name,
        buyer: { fullName: r.full_name, phone: r.phone },
      })),
      nextCursor: rows.length > q.limit ? encodeCursor(last.created_at_text, last.id) : null,
    };
  }

  /** Numbers for one Vietnam day (default today): `date` is the bags' service date. */
  @Get('overview')
  @ApiQuery({ name: 'date', required: false, description: 'YYYY-MM-DD, default today (Vietnam)' })
  async overview(@Query() raw: Record<string, unknown>) {
    const date = parseDate(raw.date) ?? vnDate();
    const [activeStores, listings, byStatus] = await Promise.all([
      this.prisma.store.count({ where: { status: 'ACTIVE' } }),
      this.prisma.bagListing.aggregate({
        where: { serviceDate: new Date(`${date}T00:00:00Z`), status: 'open' },
        _count: true,
        _sum: { quantityLeft: true },
      }),
      this.prisma.$queryRaw<{ status: string; reservations: number; bags: number; value: number }[]>`
        SELECT status::text AS status, count(*)::int AS reservations, sum(quantity)::int AS bags,
               sum(unit_price * quantity)::int AS value
        FROM reservations WHERE service_date = ${date}::date GROUP BY status`,
    ]);
    const zero = { reservations: 0, bags: 0, value: 0 };
    const stat = (s: string) => {
      const r = byStatus.find((x) => x.status === s);
      return r ? { reservations: r.reservations, bags: r.bags, value: r.value } : zero;
    };
    return {
      date,
      activeStores,
      openListings: listings._count,
      bagsLeft: listings._sum.quantityLeft ?? 0,
      reservations: { reserved: stat('reserved'), picked_up: stat('picked_up'), cancelled: stat('cancelled'), no_show: stat('no_show'), pending_payment: stat('pending_payment'), expired: stat('expired'), refund_due: stat('refund_due'), refunded: stat('refunded') },
      /** Value of bags still reserved (unit price x quantity), whole VND. */
      reservedValue: stat('reserved').value,
    };
  }
}
