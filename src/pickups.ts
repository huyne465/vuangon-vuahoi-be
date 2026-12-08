import { Body, Controller, HttpCode, Injectable, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { AuthGuard } from './auth.js';
import { ApiError } from './common/api-error.js';
import { bookSale } from './ledger.js';
import { PrismaService } from './prisma.service.js';
import { StoreAccessGuard, type StoreRequest } from './store-access.js';

/** A ticket can still be handed over this long after its pickup window ends. */
const GRACE_MS = 30 * 60_000;
const CODE = /^[23456789A-HJ-NP-Z]{8}$/;
const QR_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** 30 requests a minute per signed-in person per store, so a stolen token cannot guess backup codes. */
@Injectable()
export class PickupThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>) {
    return `${req.user?.id}:${req.params?.storeId}`;
  }
}

export type PickupState = 'eligible' | 'early' | 'expired' | 'already_picked' | 'cancelled' | 'unpaid';

const include = { listing: { include: { template: true } } } as const;
type Ticket = NonNullable<Awaited<ReturnType<PickupsController['find']>>>;

export function pickupState(t: { status: string; listing: { pickupStart: Date; pickupEnd: Date } }, now: Date): PickupState {
  if (t.status === 'picked_up') return 'already_picked';
  if (t.status === 'pending_payment') return 'unpaid';
  if (t.status !== 'reserved') return 'cancelled';
  if (now.getTime() > t.listing.pickupEnd.getTime() + GRACE_MS) return 'expired';
  return now < t.listing.pickupStart ? 'early' : 'eligible';
}

@Controller('store/:storeId/pickups')
@UseGuards(AuthGuard, StoreAccessGuard)
@ApiBearerAuth()
export class PickupsController {
  constructor(private readonly prisma: PrismaService) {}

  /** Looks a ticket up by QR content or the 8-character backup code; only this store's tickets are found. */
  async find(storeId: string, where: { id: string } | { code: string } | { qrToken: string }) {
    return this.prisma.reservation.findFirst({
      where: { ...where, listing: { template: { storeId } } },
      include,
    });
  }

  private async summary(t: Ticket, now: Date) {
    // No foreign key to profiles; the buyer's name and phone are what the counter needs.
    const buyer = await this.prisma.profile.findUnique({ where: { id: t.userId } });
    return {
      state: pickupState(t, now),
      reservation: {
        id: t.id,
        code: t.code,
        status: t.status,
        quantity: t.quantity,
        unitPrice: t.unitPrice,
        totalPrice: t.unitPrice * t.quantity,
        paymentMethod: t.paymentMethod,
        /** Whole VND the store collects at the counter: the total for a cash ticket, 0 when paid online. */
        amountDue: t.paymentMethod === 'cash' ? t.unitPrice * t.quantity : 0,
        pickupStart: t.listing.pickupStart.toISOString(),
        pickupEnd: t.listing.pickupEnd.toISOString(),
        bagName: t.listing.template.name,
        buyer: { fullName: buyer?.fullName ?? null, phone: buyer?.phone ?? null },
        pickedUpAt: t.pickedUpAt?.toISOString() ?? null,
        pickedUpQuantity: t.pickedUpQuantity,
      },
    };
  }

  @Post('verify')
  @HttpCode(200)
  @UseGuards(PickupThrottlerGuard)
  async verify(@Param('storeId', ParseUUIDPipe) storeId: string, @Body() body: unknown) {
    const raw = (body as { code?: unknown } | null)?.code;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 100) throw new ApiError(400, 'BAD_REQUEST', 'code is required');
    const compact = raw.replace(/\s+/g, '');
    const code = compact.toUpperCase();
    const ticket = QR_TOKEN.test(compact)
      ? await this.find(storeId, { qrToken: compact })
      : CODE.test(code)
        ? await this.find(storeId, { code })
        : null;
    if (!ticket) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket at this store');
    return this.summary(ticket, new Date());
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @UseGuards(PickupThrottlerGuard)
  async confirm(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Req() req: StoreRequest,
  ) {
    const quantity = (body as { quantity?: unknown } | null)?.quantity;
    if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 3)
      throw new ApiError(400, 'BAD_REQUEST', 'quantity must be a whole number from 1 to 3');
    const ticket = await this.find(storeId, { id });
    if (!ticket) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket at this store');
    if ((quantity as number) > ticket.quantity) throw new ApiError(400, 'BAD_REQUEST', 'more bags than were reserved');

    const now = new Date();
    // One conditional UPDATE: of two phones confirming at once exactly one matches `status = reserved`.
    const done = await this.prisma.$transaction(async (tx) => {
      const flipped = await tx.reservation.updateMany({
        where: { id, status: 'reserved', listing: { pickupEnd: { gte: new Date(now.getTime() - GRACE_MS) } } },
        data: { status: 'picked_up', pickedUpAt: now, pickedUpBy: req.user!.id, pickedUpQuantity: quantity as number },
      });
      if (flipped.count) await bookSale(tx, id); // paid online: the store's share becomes payable
      return flipped;
    });
    const after = (await this.find(storeId, { id }))!;
    if (!done.count) {
      if (after.status === 'picked_up') throw new ApiError(409, 'ALREADY_PICKED_UP', 'this ticket was already picked up');
      if (after.status === 'pending_payment') throw new ApiError(409, 'PAYMENT_PENDING', 'the buyer has not paid yet');
      if (after.status === 'cancelled' || after.status === 'expired' || after.status === 'refund_due' || after.status === 'refunded') throw new ApiError(409, 'RESERVATION_CANCELLED', 'the buyer cancelled this ticket');
      throw new ApiError(409, 'PICKUP_WINDOW_CLOSED', 'the pickup window closed more than 30 minutes ago');
    }
    return this.summary(after, now);
  }
}
