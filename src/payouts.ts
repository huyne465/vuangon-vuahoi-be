import { ApiError } from './common/api-error.js';
import type { Prisma } from './generated/prisma/client.js';

/** Days after the service date before what a store earned online can be paid out (refund and dispute window). */
export const PAYOUT_HOLD_DAYS = 7;

export interface StoreBalance {
  /** Everything owed to the store for online-paid tickets so far. */
  sellerPayableVnd: number;
  /** Already paid out. */
  paidOutVnd: number;
  /** sellerPayable − paidOut. */
  balanceVnd: number;
  /** What may be paid out now: payable from tickets at least PAYOUT_HOLD_DAYS old, minus what was paid out. */
  availableVnd: number;
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** The store's online balance, from the ledger alone (append-only, so these sums are the truth). */
export async function storeBalance(db: Db, storeId: string): Promise<StoreBalance> {
  const [row] = await db.$queryRaw<{ payable: bigint; eligible: bigint; paid_out: bigint }[]>`
    SELECT
      coalesce(sum(le.amount_vnd) FILTER (WHERE le.kind = 'SELLER_PAYABLE'), 0) AS payable,
      coalesce(sum(le.amount_vnd) FILTER (
        WHERE le.kind = 'SELLER_PAYABLE'
          AND r.service_date <= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ${PAYOUT_HOLD_DAYS}::int), 0) AS eligible,
      coalesce(-sum(le.amount_vnd) FILTER (WHERE le.kind = 'PAYOUT'), 0) AS paid_out
    FROM ledger_entries le
    LEFT JOIN reservations r ON r.id = le.reservation_id
    WHERE le.store_id = ${storeId}::uuid`;
  const payable = Number(row!.payable);
  const paidOut = Number(row!.paid_out);
  return {
    sellerPayableVnd: payable,
    paidOutVnd: paidOut,
    balanceVnd: payable - paidOut,
    availableVnd: Math.max(0, Number(row!.eligible) - paidOut),
  };
}

const bad = (message: string) => new ApiError(400, 'BAD_REQUEST', message);

/** `POST /admin/stores/:id/payouts` body: a whole-VND amount and the bank transfer's reference. */
export function parsePayout(body: unknown): { amountVnd: number; reference: string } {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (!Number.isInteger(b.amountVnd) || (b.amountVnd as number) <= 0) throw bad('amountVnd must be a positive whole number');
  if (typeof b.reference !== 'string' || !b.reference.trim() || b.reference.length > 200)
    throw bad('reference is required (the transfer reference, at most 200 characters)');
  return { amountVnd: b.amountVnd as number, reference: b.reference.trim() };
}

/** `POST /admin/payments/:id/mark-refunded` body: the reference of a refund made outside the provider's API. */
export function parseManualRefund(body: unknown): { reference: string } {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b.reference !== 'string' || !b.reference.trim() || b.reference.length > 200)
    throw bad('reference is required (how the money was returned, at most 200 characters)');
  return { reference: b.reference.trim() };
}
