import { Body, Controller, Headers, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { isOnSale } from './catalog.js';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';
import { PrismaService } from './prisma.service.js';
import {
  MAX_BAGS_PER_DAY,
  newCode,
  newQrToken,
  parseIdempotencyKey,
  parseReservationRequest,
  toReservationDto,
} from './reservations.js';

const withBag = { listing: { include: { template: { include: { store: true } } } } } as const;

@Controller('reservations')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class ReservationsController {
  private readonly mediaUrl = loadConfig().mediaUrl;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Holds 1-3 bags, paid at the store (201). Sending the same Idempotency-Key again returns that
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
    const { listingId, quantity } = parseReservationRequest(body);
    const idempotencyKey = parseIdempotencyKey(rawKey);
    const now = new Date();

    const { reservation, replayed } = await this.prisma.$transaction(async (tx) => {
      // Locking the profile row queues one person's bookings, so the key lookup and the daily
      // count below cannot race with a double tap or a second phone.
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

      const booked = await tx.reservation.aggregate({
        where: { userId: user.id, serviceDate: listing.serviceDate },
        _sum: { quantity: true },
      });
      if ((booked._sum.quantity ?? 0) + quantity > MAX_BAGS_PER_DAY)
        throw new ApiError(409, 'DAILY_QUOTA_EXCEEDED', `at most ${MAX_BAGS_PER_DAY} bags a day`);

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
        },
        include: withBag,
      });
      return { reservation: created, replayed: false };
    });

    res.status(replayed ? 200 : 201);
    return toReservationDto(reservation, this.mediaUrl);
  }
}
