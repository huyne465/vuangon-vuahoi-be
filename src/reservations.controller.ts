import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { isOnSale } from './catalog.js';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';
import { refundPaid } from './ledger.js';
import { PrismaService } from './prisma.service.js';
import {
  HOLD_MINUTES,
  newCode,
  newQrToken,
  parseIdempotencyKey,
  parseReservationRequest,
  toReservationDto,
} from './reservations.js';

const withBag = { issue: { select: { status: true, adminNote: true } }, listing: { include: { template: { include: { store: true } } } } } as const;

@Controller('reservations')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class ReservationsController {
  private readonly mediaUrl = loadConfig().mediaUrl;
  private readonly paymentsMode = loadConfig().paymentsMode;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Holds 1-3 bags (201). `paymentMethod` `cash` (paid at the counter) is `reserved` at once; `online` (VNPay, sandbox only) starts
   * `pending_payment` with a short hold. Default: `online` when payments are on, else `cash`. Sending the same Idempotency-Key again returns that
   * reservation (200) instead of booking twice.
   */
  @Post()
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'A new UUID per booking, reused on retry' })
  async create(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') rawKey: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { listingId, quantity, paymentMethod: asked } = parseReservationRequest(body);
    const online = this.paymentsMode === 'sandbox';
    const paymentMethod = asked ?? (online ? 'online' : 'cash');
    if (paymentMethod === 'online' && !online) throw new ApiError(400, 'PAYMENT_METHOD_UNAVAILABLE', 'online payment is not available');
    const idempotencyKey = parseIdempotencyKey(rawKey);
    const now = new Date();

    const { reservation, replayed } = await this.prisma.$transaction(async (tx) => {
      // Locking the profile row queues one person's bookings, so the key lookup
      // below cannot race with a double tap or a second phone.
      const profile = await tx.$queryRaw<unknown[]>`SELECT 1 FROM profiles WHERE id = ${user.id}::uuid FOR UPDATE`;
      if (!profile.length) throw new ApiError(409, 'PROFILE_REQUIRED', 'save a name and phone number first');

      const previous = await tx.reservation.findUnique({
        where: { userId_idempotencyKey: { userId: user.id, idempotencyKey } },
        include: withBag,
      });
      if (previous) {
        if (previous.listingId !== listingId || previous.quantity !== quantity)
          throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'this Idempotency-Key was used for a different booking');
        return { reservation: previous, replayed: true };
      }

      const listing = await tx.bagListing.findFirst({
        where: { id: listingId, template: { archived: false, store: { status: 'ACTIVE' } } },
        include: { template: true },
      });
      if (!listing) throw new ApiError(404, 'NOT_FOUND', 'bag not found');
      if (!isOnSale(listing, now)) throw new ApiError(409, 'BAG_UNAVAILABLE', 'this bag is paused or no longer taking bookings');

      // One atomic UPDATE: concurrent bookings queue on the row and only as many succeed as there are bags.
      const taken = await tx.bagListing.updateMany({
        where: { id: listingId, quantityLeft: { gte: quantity } },
        data: { quantityLeft: { decrement: quantity } },
      });
      if (!taken.count) throw new ApiError(409, 'STOCK_UNAVAILABLE', 'not enough bags left');

      const created = await tx.reservation.create({
        data: {
          userId: user.id,
          listingId,
          serviceDate: listing.serviceDate,
          quantity,
          unitPrice: listing.template.salePrice,
          code: newCode(),
          qrToken: newQrToken(),
          idempotencyKey,
          email: user.email,
          paymentMethod,
          ...(paymentMethod === 'online'
            ? { status: 'pending_payment' as const, holdExpiresAt: new Date(now.getTime() + HOLD_MINUTES * 60_000) }
            : {}),
        },
        include: withBag,
      });
      return { reservation: created, replayed: false };
    });

    res.status(replayed ? 200 : 201);
    return toReservationDto(reservation, this.mediaUrl);
  }
}

/** The signed-in buyer's own tickets. Anyone else's id is simply not found. */
@Controller('me/reservations')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class MyReservationsController {
  private readonly mediaUrl = loadConfig().mediaUrl;

  constructor(private readonly prisma: PrismaService) {}

  /** Latest pickup first. */
  // ponytail: last 50, no paging; add a cursor when someone has more than 50 tickets worth scrolling back to.
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const rows = await this.prisma.reservation.findMany({
      where: { userId: user.id },
      include: withBag,
      orderBy: [{ listing: { pickupStart: 'desc' } }, { createdAt: 'desc' }],
      take: 50,
    });
    return { items: rows.map((r) => toReservationDto(r, this.mediaUrl)) };
  }

  @Get(':id')
  async one(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const row = await this.prisma.reservation.findFirst({ where: { id, userId: user.id }, include: withBag });
    if (!row) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket');
    return toReservationDto(row, this.mediaUrl);
  }

  /**
   * Abandons an unpaid hold (the bags go back on sale); cancelling again returns the same cancelled ticket.
   * A ticket paid online cannot be cancelled by the buyer (409 CANCEL_NOT_ALLOWED); refunds come from the store.
   * With no online payment (PAYMENTS_MODE=off) a ticket can be cancelled until pickup starts.
   */
  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const now = new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      const paid = await tx.payment.findFirst({ where: { reservationId: id, status: 'succeeded' }, select: { id: true } });
      if (paid) {
        const t = await tx.reservation.findFirst({ where: { id, userId: user.id }, include: withBag });
        if (!t) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket');
        throw new ApiError(409, 'CANCEL_NOT_ALLOWED', 'Vé đã thanh toán không thể hủy');
      }
      // Only a reserved or held ticket before pickup flips; concurrent cancels queue on the row and the rest flip nothing,
      // so the bags go back once.
      const flipped = await tx.reservation.updateMany({
        where: { id, userId: user.id, status: { in: ['reserved', 'pending_payment'] }, listing: { pickupStart: { gt: now } } },
        data: { status: 'cancelled', cancelledAt: now, cancelledBy: 'buyer' },
      });
      const ticket = await tx.reservation.findFirst({ where: { id, userId: user.id }, include: withBag });
      if (!ticket) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket');
      if (flipped.count) {
        await tx.bagListing.update({
          where: { id: ticket.listingId },
          data: { quantityLeft: { increment: ticket.quantity } },
        });
        await refundPaid(tx, [ticket.id]); // paid online: the refund job sends the money back (in full, for now)
      } else if (ticket.status !== 'cancelled') {
        throw new ApiError(409, 'CANCEL_WINDOW_CLOSED', 'pickup has started; this ticket can no longer be cancelled');
      }
      return ticket;
    });
    return toReservationDto(row, this.mediaUrl);
  }
}
