import { randomBytes } from 'node:crypto';
import { Controller, Get, Header, HttpCode, Logger, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';
import { PrismaService } from './prisma.service.js';
import { IPN, vnpDate, vnpPayUrl, vnpSignedFields, vnpVerify } from './vnpay.js';

/** The buyer's IP for VNPay's fraud checks: the first X-Forwarded-For hop behind Railway's proxy. */
function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  const ip = (first || req.socket.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
  return ip === '::1' ? '127.0.0.1' : ip;
}

/**
 * Online payment with VNPay (PAYMENTS_MODE=sandbox). State changes only through the IPN, which VNPay signs and
 * retries until it gets 00 or 02; the return page the buyer lands on never changes anything.
 */
@ApiTags('payments')
@Controller('payments')
export class PaymentsController {
  private readonly log = new Logger(PaymentsController.name);
  private readonly cfg = loadConfig();

  constructor(private readonly prisma: PrismaService) {}

  /** A signed VNPay payment URL for the buyer's held ticket. Each call is a new attempt with its own reference. */
  @Post(':reservationId/checkout')
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  async checkout(@CurrentUser() user: AuthUser, @Param('reservationId', ParseUUIDPipe) id: string, @Req() req: Request) {
    const vnp = this.cfg.vnpay;
    if (this.cfg.paymentsMode !== 'sandbox' || !vnp) throw new ApiError(409, 'PAYMENT_NOT_ALLOWED', 'online payment is off');
    const now = new Date();
    const ticket = await this.prisma.reservation.findFirst({ where: { id, userId: user.id } });
    if (!ticket) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket');
    if (ticket.status !== 'pending_payment' || !ticket.holdExpiresAt || ticket.holdExpiresAt <= now)
      throw new ApiError(409, 'PAYMENT_NOT_ALLOWED', 'this ticket is not waiting for payment');

    const amountVnd = ticket.unitPrice * ticket.quantity;
    const txnRef = randomBytes(12).toString('hex'); // 24 alphanumerics, unique per attempt
    // The refund call must quote this attempt's vnp_CreateDate: derive it from the stored row, not the clock.
    const payment = await this.prisma.payment.create({ data: { reservationId: ticket.id, txnRef, amountVnd } });
    const url = vnpPayUrl(
      vnp.url,
      {
        vnp_Version: '2.1.0',
        vnp_Command: 'pay',
        vnp_TmnCode: vnp.tmnCode,
        vnp_Amount: String(amountVnd * 100),
        vnp_CurrCode: 'VND',
        vnp_TxnRef: txnRef,
        vnp_OrderInfo: `Thanh toan ve ${ticket.code}`, // ASCII: VNPay rejects diacritics here
        vnp_OrderType: 'other',
        vnp_Locale: 'vn',
        vnp_ReturnUrl: `${this.cfg.apiPublicUrl}/payments/vnpay/return`,
        vnp_IpAddr: clientIp(req),
        vnp_CreateDate: vnpDate(payment.createdAt),
        vnp_ExpireDate: vnpDate(ticket.holdExpiresAt),
      },
      vnp.hashSecret,
    );
    this.log.log(`checkout ${txnRef} for reservation ${ticket.id}`);
    return { url, txnRef, expiresAt: ticket.holdExpiresAt.toISOString() };
  }

  /**
   * VNPay's server-to-server notification. Order: signature (97), payment (01), amount (04), already handled (02).
   * Then one transaction flips the payment once (`WHERE status = 'pending'`, so a duplicate or concurrent IPN does
   * nothing) and, when paid, records the money and turns the hold into a ticket — or marks it for refund if the
   * hold was lost meanwhile. Always HTTP 200 with VNPay's JSON.
   */
  @Get('vnpay/ipn')
  @HttpCode(200)
  async ipn(@Query() query: Record<string, unknown>) {
    const vnp = this.cfg.vnpay;
    if (!vnp) return IPN.unknown;
    if (!vnpVerify(query, vnp.hashSecret)) return IPN.badSignature;
    const fields = vnpSignedFields(query);
    const payment = fields.vnp_TxnRef ? await this.prisma.payment.findUnique({ where: { txnRef: fields.vnp_TxnRef } }) : null;
    if (!payment) return IPN.notFound;
    if (fields.vnp_Amount !== String(payment.amountVnd * 100)) return IPN.badAmount;
    if (payment.status !== 'pending') return IPN.alreadyConfirmed;

    const paid = fields.vnp_ResponseCode === '00' && fields.vnp_TransactionStatus === '00';
    const handled = await this.prisma.$transaction(async (tx) => {
      const flipped = await tx.payment.updateMany({
        where: { id: payment.id, status: 'pending' },
        data: { status: paid ? 'succeeded' : 'failed', providerTxnNo: fields.vnp_TransactionNo ?? null, raw: fields },
      });
      if (!flipped.count) return false; // a concurrent copy of this IPN got here first
      if (!paid) return true; // the hold stays; the buyer may try again until it expires

      const ticket = await tx.reservation.findUniqueOrThrow({
        where: { id: payment.reservationId },
        include: { listing: { include: { template: true } } },
      });
      await tx.ledgerEntry.create({
        data: {
          storeId: ticket.listing.template.storeId,
          reservationId: ticket.id,
          paymentId: payment.id,
          kind: 'PAYMENT',
          amountVnd: payment.amountVnd,
        },
      });
      // Paid while held: the hold becomes a ticket (the confirmation email job sends it as for any booking).
      const held = await tx.reservation.updateMany({
        where: { id: ticket.id, status: 'pending_payment' },
        data: { status: 'reserved', holdExpiresAt: null },
      });
      if (!held.count) {
        // The money arrived but this payment cannot be used: the hold lapsed or was cancelled (the ticket is lost),
        // or the ticket was already paid by another attempt (it stays valid). Either way, refund this payment (T18).
        await tx.payment.update({ where: { id: payment.id }, data: { status: 'refund_due' } });
        await tx.reservation.updateMany({
          where: { id: ticket.id, status: { in: ['expired', 'cancelled'] } },
          data: { status: 'refund_due' },
        });
        this.log.warn(`payment ${payment.txnRef} arrived for reservation ${ticket.id} in status ${ticket.status}: refund due`);
      }
      return true;
    });
    return handled ? IPN.ok : IPN.alreadyConfirmed;
  }

  /** Where VNPay sends the buyer back. The app's WebView closes on this URL and asks the API for the ticket. */
  @Get('vnpay/return')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  returnPage(@Query() query: Record<string, unknown>) {
    const vnp = this.cfg.vnpay;
    const paid = !!vnp && vnpVerify(query, vnp.hashSecret) && query.vnp_ResponseCode === '00';
    const [title, line] = paid
      ? ['Đang xác nhận thanh toán…', 'Bạn có thể quay lại ứng dụng. Vé sẽ hiện trong Vé của tôi sau ít giây.']
      : ['Thanh toán chưa hoàn tất', 'Bạn có thể quay lại ứng dụng và thử lại trước khi hết hạn giữ chỗ.'];
    return `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title></head><body style="margin:0;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;background:#F7F8F7;color:#182420">
<div style="max-width:420px;margin:15vh auto;padding:0 24px;text-align:center">
<div style="font-weight:800;color:#C3441B;font-size:18px;margin-bottom:24px">Vừa Ngon Vừa Hời</div>
<h1 style="font-size:22px;margin:0 0 8px">${title}</h1><p style="color:#54625E;line-height:1.6;margin:0">${line}</p></div></body></html>`;
  }
}
