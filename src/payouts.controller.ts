import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AdminGuard } from './admin.controller.js';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { ApiError } from './common/api-error.js';
import { parseManualRefund, parsePayout, storeBalance } from './payouts.js';
import { PrismaService } from './prisma.service.js';

/** Money out: payouts to stores (online sales) and refunds that need an admin. */
@ApiTags('admin')
@Controller('admin')
@UseGuards(AuthGuard, AdminGuard)
@ApiBearerAuth()
export class PayoutsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('stores/:id/balance')
  async balance(@Param('id', ParseUUIDPipe) storeId: string) {
    await this.store(storeId);
    return storeBalance(this.prisma, storeId);
  }

  /**
   * Records a bank transfer to the store. Only what is available (≥ 7 days old, not yet paid out) can go out; the
   * store row is locked so two admins cannot pay out the same money twice.
   */
  @Post('stores/:id/payouts')
  async payout(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) storeId: string, @Body() body: unknown) {
    const { amountVnd, reference } = parsePayout(body);
    const created = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<unknown[]>`SELECT 1 FROM stores WHERE id = ${storeId}::uuid FOR UPDATE`;
      if (!locked.length) throw new ApiError(404, 'NOT_FOUND', 'store not found');
      const { availableVnd } = await storeBalance(tx, storeId);
      if (amountVnd > availableVnd)
        throw new ApiError(409, 'PAYOUT_EXCEEDS_BALANCE', `at most ${availableVnd} VND can be paid out now`);
      const payout = await tx.payout.create({ data: { storeId, amountVnd, reference, createdBy: admin.id } });
      await tx.ledgerEntry.create({ data: { storeId, payoutId: payout.id, kind: 'PAYOUT', amountVnd: -amountVnd, note: reference } });
      return payout;
    });
    return { ...created, createdAt: created.createdAt.toISOString(), balance: await storeBalance(this.prisma, storeId) };
  }

  @Get('stores/:id/payouts')
  async payouts(@Param('id', ParseUUIDPipe) storeId: string) {
    await this.store(storeId);
    const items = await this.prisma.payout.findMany({ where: { storeId }, orderBy: { createdAt: 'desc' }, take: 200 });
    return { items: items.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })) };
  }

  /** Online payments to send back: waiting for the refund job, given up after 5 failures, or done. */
  @Get('refunds')
  @ApiQuery({ name: 'status', required: false, enum: ['refund_due', 'refunded'] })
  async refunds(@Query('status') status?: string) {
    if (status !== undefined && status !== 'refund_due' && status !== 'refunded')
      throw new ApiError(400, 'BAD_REQUEST', 'status must be refund_due or refunded');
    const rows = await this.prisma.payment.findMany({
      where: { status: status ? (status as 'refund_due' | 'refunded') : { in: ['refund_due', 'refunded'] } },
      include: { reservation: { include: { listing: { include: { template: { include: { store: true } } } } } } },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return {
      items: rows.map((p) => ({
        id: p.id,
        txnRef: p.txnRef,
        amountVnd: p.amountVnd,
        status: p.status,
        refundAttempts: p.refundAttempts,
        refundError: p.refundError,
        refundedAt: p.refundedAt?.toISOString() ?? null,
        reservation: { id: p.reservationId, code: p.reservation.code, status: p.reservation.status },
        store: { id: p.reservation.listing.template.store.id, name: p.reservation.listing.template.store.name },
      })),
    };
  }

  /** After returning the money by hand (the job gave up), record it: same effect as a successful provider refund. */
  @Post('payments/:id/mark-refunded')
  async markRefunded(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { reference } = parseManualRefund(body);
    await this.prisma.$transaction(async (tx) => {
      const flipped = await tx.payment.updateMany({
        where: { id, status: 'refund_due' },
        data: { status: 'refunded', refundedAt: new Date(), refundError: null },
      });
      const p = await tx.payment.findUnique({ where: { id }, include: { reservation: { include: { listing: { include: { template: true } } } } } });
      if (!p) throw new ApiError(404, 'NOT_FOUND', 'payment not found');
      if (!flipped.count) throw new ApiError(409, 'PAYMENT_NOT_REFUND_DUE', `this payment is ${p.status}, not waiting for a refund`);
      await tx.ledgerEntry.create({
        data: {
          storeId: p.reservation.listing.template.storeId,
          reservationId: p.reservationId,
          paymentId: p.id,
          kind: 'REFUND',
          amountVnd: -p.amountVnd,
          note: `manual: ${reference}`,
        },
      });
      await tx.reservation.updateMany({ where: { id: p.reservationId, status: 'refund_due' }, data: { status: 'refunded' } });
    });
    return { id, status: 'refunded' };
  }

  private async store(id: string) {
    const s = await this.prisma.store.findUnique({ where: { id }, select: { id: true } });
    if (!s) throw new ApiError(404, 'NOT_FOUND', 'store not found');
  }
}
