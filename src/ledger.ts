import type { Prisma } from './generated/prisma/client.js';
import { splitSale } from './money.js';

type Tx = Prisma.TransactionClient;

/**
 * Books the sale of an online-paid ticket once it is settled — picked up, or a no-show (not refunded): the platform's
 * commission, the tax withheld, and what is owed to the store, split from the amount the buyer paid.
 * Tickets paid at the store have no payment here and book nothing (their commission is settled per period).
 * Call it in the same transaction as the conditional status flip (reserved → picked_up / no_show): that flip happens
 * at most once per ticket, so the sale is booked at most once.
 */
export async function bookSale(tx: Tx, reservationId: string): Promise<void> {
  const payment = await tx.payment.findFirst({
    where: { reservationId, status: 'succeeded' },
    include: { reservation: { include: { listing: { include: { template: { include: { store: true } } } } } } },
  });
  if (!payment) return;
  const store = payment.reservation.listing.template.store;
  const { commission, withholding, sellerPayable } = splitSale(payment.amountVnd, store.commissionBps);
  const rows = (
    [
      ['COMMISSION', commission],
      ['WITHHOLDING', withholding],
      ['SELLER_PAYABLE', sellerPayable],
    ] as const
  ).filter(([, amount]) => amount !== 0); // the ledger refuses zero rows (e.g. a 0% commission)
  await tx.ledgerEntry.createMany({
    data: rows.map(([kind, amountVnd]) => ({ storeId: store.id, reservationId, paymentId: payment.id, kind, amountVnd })),
  });
}

/** Sends back what the buyer paid online for tickets cancelled before pickup: their payments go to the refund job. */
export async function refundPaid(tx: Tx, reservationIds: string[]): Promise<void> {
  if (!reservationIds.length) return;
  await tx.payment.updateMany({ where: { reservationId: { in: reservationIds }, status: 'succeeded' }, data: { status: 'refund_due' } });
}

/**
 * Undoes the booked sale of a refunded ticket: for each COMMISSION / WITHHOLDING / SELLER_PAYABLE line it holds,
 * appends a negative line of the same kind (note `ISSUE_REVERSAL`). The ledger is append-only, so this is a correction,
 * not an edit; the store's payable and the platform's commission for the ticket net to 0. If the store was already paid
 * out, the balance goes negative and `storeBalance` carries that into the next payout (available is clamped at 0).
 * Call it once, in the same transaction as the one-time pending → approved flip. A ticket with no booked sale
 * (paid at the store, or never picked up) gets nothing.
 */
export async function reverseSale(tx: Tx, reservationId: string): Promise<void> {
  const booked = await tx.ledgerEntry.groupBy({
    by: ['storeId', 'paymentId', 'kind'],
    where: { reservationId, kind: { in: ['COMMISSION', 'WITHHOLDING', 'SELLER_PAYABLE'] } },
    _sum: { amountVnd: true },
  });
  const rows = booked.filter((b) => b._sum.amountVnd);
  if (!rows.length) return;
  await tx.ledgerEntry.createMany({
    data: rows.map((b) => ({ storeId: b.storeId, reservationId, paymentId: b.paymentId, kind: b.kind, amountVnd: -b._sum.amountVnd!, note: 'ISSUE_REVERSAL' })),
  });
}
