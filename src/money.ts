/** Withholding on the gross sale, in basis points (1.5%). */
export const WITHHOLDING_BPS = 150;

/** Whole VND, rounded half-up. */
const portion = (gross: number, bps: number) => Math.floor((gross * bps + 5000) / 10_000);

/**
 * Splits one sale. Commission and withholding are each rounded half-up on the gross; the store gets the rest,
 * so the three parts always add up to the gross and none is negative.
 */
export function splitSale(grossVnd: number, commissionBps: number, withholdingBps = WITHHOLDING_BPS) {
  if (!Number.isSafeInteger(grossVnd) || grossVnd < 0) throw new RangeError('gross must be whole VND, 0 or more');
  for (const bps of [commissionBps, withholdingBps])
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError('basis points must be 0-10000');
  if (commissionBps + withholdingBps > 10_000) throw new RangeError('commission and withholding exceed the sale');
  const commission = portion(grossVnd, commissionBps);
  // Both round up at worst by 1 each; cap so the rounding never pushes the store below zero.
  const withholding = Math.min(portion(grossVnd, withholdingBps), grossVnd - commission);
  return { commission, withholding, sellerPayable: grossVnd - commission - withholding };
}
