import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { loadConfig, type VnpayConfig } from './config.js';
import { PrismaService } from './prisma.service.js';
import { vnpDate, vnpRefundBody, vnpVerifyRefundResponse } from './vnpay.js';

export interface RefundAttempt {
  txnRef: string;
  amountVnd: number;
  /** VNPay's transaction number from the IPN. */
  transactionNo: string | null;
  /** When the payment attempt was created: VNPay's vnp_CreateDate for it. */
  createdAt: Date;
}

/** `ok` only when the provider confirmed the refund; `code` is its answer code (or ours: HTTP_xxx, BAD_SIGNATURE, NETWORK). */
export interface RefundResult {
  ok: boolean;
  code: string;
}

export interface PaymentGateway {
  refund(attempt: RefundAttempt): Promise<RefundResult>;
}

/** The gateway, or null while payments are off (the refund job then does nothing). */
export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

/** VNPay's merchant API: a full refund (vnp_TransactionType=02) of one payment. */
export class VnpayGateway implements PaymentGateway {
  constructor(private readonly cfg: VnpayConfig) {}

  async refund(a: RefundAttempt): Promise<RefundResult> {
    const body = vnpRefundBody(
      {
        vnp_RequestId: randomBytes(16).toString('hex'),
        vnp_Version: '2.1.0',
        vnp_Command: 'refund',
        vnp_TmnCode: this.cfg.tmnCode,
        vnp_TransactionType: '02',
        vnp_TxnRef: a.txnRef,
        vnp_Amount: String(a.amountVnd * 100),
        vnp_TransactionNo: a.transactionNo ?? '',
        vnp_TransactionDate: vnpDate(a.createdAt),
        vnp_CreateBy: 'vnvh-refund-job',
        vnp_CreateDate: vnpDate(new Date()),
        vnp_IpAddr: '127.0.0.1',
        vnp_OrderInfo: `Hoan tien ${a.txnRef}`,
      },
      this.cfg.hashSecret,
    );
    let res: Response;
    try {
      res = await fetch(this.cfg.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
    if (!res.ok) return { ok: false, code: `HTTP_${res.status}` };
    const answer = (await res.json()) as Record<string, unknown>;
    // An unsigned or forged "00" must never mark money as returned.
    if (!vnpVerifyRefundResponse(answer, this.cfg.hashSecret)) return { ok: false, code: 'BAD_SIGNATURE' };
    const code = typeof answer.vnp_ResponseCode === 'string' ? answer.vnp_ResponseCode : '';
    return { ok: code === '00', code };
  }
}

export const paymentGatewayProvider = {
  provide: PAYMENT_GATEWAY,
  useFactory: (): PaymentGateway | null => {
    const vnp = loadConfig().vnpay;
    return vnp ? new VnpayGateway(vnp) : null;
  },
};

export const MAX_REFUND_ATTEMPTS = 5;
const BATCH = 10;

/**
 * Sends back payments marked `refund_due`, one row and one transaction at a time (`FOR UPDATE SKIP LOCKED`, so two
 * instances never refund the same payment). Success: the payment is `refunded`, the ledger gets a negative REFUND,
 * a `refund_due` ticket becomes `refunded`. Failure: the attempt is counted; after 5 an admin takes over.
 */
@Injectable()
export class RefundJob implements OnModuleInit {
  private readonly log = new Logger(RefundJob.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway | null,
  ) {}

  onModuleInit() {
    if (!this.gateway) this.log.log('payments are off: the refund job is idle');
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const { refunded, failed } = await this.runBatch();
      if (refunded || failed) this.log.log(`refunds: ${refunded} done, ${failed} failed`);
    } catch (e) {
      this.log.error(`refund run failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async runBatch(limit = BATCH): Promise<{ refunded: number; failed: number }> {
    const out = { refunded: 0, failed: 0 };
    const gateway = this.gateway;
    if (!gateway) return out;
    const handled: string[] = [];
    for (let i = 0; i < limit; i++) {
      const id = await this.prisma.$transaction(
        async (tx) => {
          const [row] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM payments
            WHERE status = 'refund_due' AND refund_attempts < ${MAX_REFUND_ATTEMPTS} AND id <> ALL(${handled}::uuid[])
            ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED`;
          if (!row) return null;
          const p = await tx.payment.findUniqueOrThrow({
            where: { id: row.id },
            include: { reservation: { include: { listing: { include: { template: true } } } } },
          });
          const result = await gateway.refund({
            txnRef: p.txnRef,
            amountVnd: p.amountVnd,
            transactionNo: p.providerTxnNo,
            createdAt: p.createdAt,
          });
          if (result.ok) {
            const now = new Date();
            await tx.payment.update({ where: { id: p.id }, data: { status: 'refunded', refundedAt: now, refundError: null } });
            await tx.ledgerEntry.create({
              data: {
                storeId: p.reservation.listing.template.storeId,
                reservationId: p.reservationId,
                paymentId: p.id,
                kind: 'REFUND',
                amountVnd: -p.amountVnd,
              },
            });
            await tx.reservation.updateMany({ where: { id: p.reservationId, status: 'refund_due' }, data: { status: 'refunded' } });
            out.refunded++;
          } else {
            await tx.payment.update({ where: { id: p.id }, data: { refundAttempts: { increment: 1 }, refundError: result.code } });
            out.failed++;
            this.log.warn(`refund of payment ${p.txnRef} failed: ${result.code}`);
          }
          return p.id;
        },
        { timeout: 30_000, maxWait: 5_000 },
      );
      if (!id) break;
      handled.push(id);
    }
    return out;
  }
}
