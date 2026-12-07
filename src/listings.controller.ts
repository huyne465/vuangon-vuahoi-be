import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from './auth.js';
import { BOOKING_CUTOFF_MS, isBookable } from './catalog.js';
import { ApiError } from './common/api-error.js';
import { addDays, vnDate } from './common/vn-time.js';
import { Prisma } from './generated/prisma/client.js';
import type { ListingStatus } from './generated/prisma/enums.js';
import {
  parseDay,
  parseListingCreate,
  parseListingPatch,
  parseSellDay,
} from './listings.js';
import { PrismaService } from './prisma.service.js';
import { OwnerOnly, StoreAccessGuard } from './store-access.js';

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * A store's daily schedule: which bag templates it sells on a day, how many, and when they are picked up. Members read
 * it; owners change it. Past days are read-only (housekeeping closes them).
 */
@ApiTags('store')
@Controller('store/:storeId/listings')
@UseGuards(AuthGuard, StoreAccessGuard)
@ApiBearerAuth()
export class ListingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@Param('storeId') storeId: string, @Query('date') date: unknown) {
    return this.day(storeId, parseDay(date, 'date', vnDate()));
  }

  @Post()
  @OwnerOnly()
  async create(@Param('storeId') storeId: string, @Body() body: unknown) {
    const input = parseListingCreate(body, new Date());
    const template = await this.prisma.bagTemplate.findFirst({
      where: { id: input.templateId, storeId },
    });
    if (!template)
      throw new ApiError(
        404,
        'NOT_FOUND',
        'no such bag template in this store',
      );
    if (template.archived)
      throw new ApiError(
        409,
        'TEMPLATE_ARCHIVED',
        'this bag is no longer sold; unarchive it first',
      );
    try {
      const created = await this.prisma.bagListing.create({
        data: {
          templateId: template.id,
          serviceDate: new Date(`${input.date}T00:00:00Z`),
          quantityTotal: input.quantity,
          quantityLeft: input.quantity,
          pickupStart: input.pickupStart,
          pickupEnd: input.pickupEnd,
        },
        include: { template: true },
      });
      return this.dto(created, new Date());
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ApiError(
          409,
          'LISTING_EXISTS',
          'this bag is already on that day; change its quantity instead',
        );
      throw e;
    }
  }

  /**
   * New quantity (never below what is already booked) and/or pickup window (only while nobody has booked). One
   * conditional UPDATE, so a booking landing at the same moment is either counted or refused, never lost.
   */
  @Patch(':listingId')
  @OwnerOnly()
  async update(
    @Param('storeId') storeId: string,
    @Param('listingId', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    const now = new Date();
    const listing = await this.editable(storeId, id, now);
    const patch = parseListingPatch(
      body,
      { ...listing, serviceDate: day(listing.serviceDate) },
      now,
    );
    const moved = patch.pickupStart !== null;
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE bag_listings SET
        quantity_left = quantity_left + COALESCE(${patch.quantity}::int, quantity_total) - quantity_total,
        quantity_total = COALESCE(${patch.quantity}::int, quantity_total),
        pickup_start = COALESCE(${patch.pickupStart}::timestamptz, pickup_start),
        pickup_end = COALESCE(${patch.pickupEnd}::timestamptz, pickup_end),
        updated_at = now()
      WHERE id = ${id}::uuid AND status <> 'closed'
        AND quantity_total - quantity_left <= COALESCE(${patch.quantity}::int, quantity_total)
        AND (NOT ${moved}::boolean OR quantity_left = quantity_total)
      RETURNING id`;
    if (rows.length === 0) {
      const fresh = await this.prisma.bagListing.findUniqueOrThrow({
        where: { id },
      });
      if (fresh.status === 'closed')
        throw new ApiError(409, 'LISTING_CLOSED', 'this day is over');
      if (moved && fresh.quantityLeft !== fresh.quantityTotal)
        throw new ApiError(
          409,
          'LISTING_HAS_BOOKINGS',
          'customers have booked this bag; its pickup time can no longer change',
        );
      throw new ApiError(
        409,
        'QUANTITY_BELOW_BOOKED',
        `${fresh.quantityTotal - fresh.quantityLeft} bags are already booked`,
      );
    }
    return this.one(id);
  }

  @Post(':listingId/pause')
  @HttpCode(200)
  @OwnerOnly()
  pause(
    @Param('storeId') storeId: string,
    @Param('listingId', ParseUUIDPipe) id: string,
  ) {
    return this.setStatus(storeId, id, 'paused');
  }

  @Post(':listingId/resume')
  @HttpCode(200)
  @OwnerOnly()
  resume(
    @Param('storeId') storeId: string,
    @Param('listingId', ParseUUIDPipe) id: string,
  ) {
    return this.setStatus(storeId, id, 'open');
  }

  /**
   * Copies one day's schedule (default yesterday) to another (default today): same bags, quantities and pickup
   * times, open, with full stock. Skips archived bags, bags already on the target day (the unique index decides, so
   * two copies at once cannot duplicate) and windows too close to now to be booked.
   */
  @Post('copy')
  @HttpCode(200)
  @OwnerOnly()
  async copy(@Param('storeId') storeId: string, @Body() body: unknown) {
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<
      string,
      unknown
    >;
    const now = new Date();
    const to = parseSellDay(b.to, 'to', now);
    const from = parseDay(b.from, 'from', addDays(to, -1));
    if (from === to)
      throw new ApiError(
        400,
        'BAD_REQUEST',
        'from and to must be different days',
      );
    const copied = await this.prisma.$executeRaw`
      INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
      SELECT l.template_id, ${to}::date, l.quantity_total, l.quantity_total,
             l.pickup_start + (${to}::date - ${from}::date) * interval '1 day',
             l.pickup_end + (${to}::date - ${from}::date) * interval '1 day', 'open', now()
      FROM bag_listings l JOIN bag_templates t ON t.id = l.template_id
      WHERE t.store_id = ${storeId}::uuid AND l.service_date = ${from}::date AND NOT t.archived
        AND l.pickup_start + (${to}::date - ${from}::date) * interval '1 day' > ${new Date(now.getTime() + BOOKING_CUTOFF_MS)}::timestamptz
      ON CONFLICT (template_id, service_date) DO NOTHING`;
    return { copied, ...(await this.day(storeId, to)) };
  }

  private async setStatus(
    storeId: string,
    id: string,
    status: Extract<ListingStatus, 'open' | 'paused'>,
  ) {
    await this.editable(storeId, id, new Date());
    const { count } = await this.prisma.bagListing.updateMany({
      where: { id, status: { not: 'closed' } },
      data: { status },
    });
    if (count === 0)
      throw new ApiError(409, 'LISTING_CLOSED', 'this day is over');
    return this.one(id);
  }

  /** This store's listing for today or later, or 404 / 409. */
  private async editable(storeId: string, id: string, now: Date) {
    const listing = await this.prisma.bagListing.findFirst({
      where: { id, template: { storeId } },
    });
    if (!listing)
      throw new ApiError(404, 'NOT_FOUND', 'no such listing in this store');
    if (listing.status === 'closed' || day(listing.serviceDate) < vnDate(now))
      throw new ApiError(409, 'LISTING_CLOSED', 'this day is over');
    return listing;
  }

  private async day(storeId: string, date: string) {
    const rows = await this.prisma.bagListing.findMany({
      where: {
        serviceDate: new Date(`${date}T00:00:00Z`),
        template: { storeId },
      },
      include: { template: true },
      orderBy: [{ pickupStart: 'asc' }, { template: { name: 'asc' } }],
    });
    const now = new Date();
    return { date, items: rows.map((r) => this.dto(r, now)) };
  }

  private async one(id: string) {
    return this.dto(
      await this.prisma.bagListing.findUniqueOrThrow({
        where: { id },
        include: { template: true },
      }),
      new Date(),
    );
  }

  private dto(
    l: Prisma.BagListingGetPayload<{ include: { template: true } }>,
    now: Date,
  ) {
    return {
      id: l.id,
      templateId: l.templateId,
      name: l.template.name,
      salePrice: l.template.salePrice,
      date: day(l.serviceDate),
      quantityTotal: l.quantityTotal,
      quantityLeft: l.quantityLeft,
      booked: l.quantityTotal - l.quantityLeft,
      pickupStart: l.pickupStart.toISOString(),
      pickupEnd: l.pickupEnd.toISOString(),
      status: l.status,
      /** On sale right now: open, before the cutoff, with stock. */
      bookable: isBookable(l, now),
    };
  }
}
