import { ApiError } from './common/api-error.js';
import { parseDate } from './admin.js';
import { vnDate } from './common/vn-time.js';

const bad = (message: string) => new ApiError(400, 'BAD_REQUEST', message);
const MAX_DAYS = 92;
const days = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;

/** `GET /admin/reconciliation` range: defaults to the current Vietnam month up to today; at most 92 days. */
export function parseRange(raw: Record<string, unknown>): { from: string; to: string } {
  const to = parseDate(raw.to, 'to') ?? vnDate();
  const from = parseDate(raw.from, 'from') ?? `${to.slice(0, 8)}01`;
  if (from > to) throw bad('from must not be after to');
  if (days(from, to) > MAX_DAYS) throw bad(`range is at most ${MAX_DAYS} days`);
  return { from, to };
}

/** `POST /admin/stores/:id/settlements` body. */
export function parseSettle(body: unknown): { from: string; to: string; note: string | null } {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const from = parseDate(b.from, 'from');
  const to = parseDate(b.to, 'to');
  if (!from || !to) throw bad('from and to are required (YYYY-MM-DD)');
  if (from > to) throw bad('from must not be after to');
  if (b.note !== undefined && b.note !== null && (typeof b.note !== 'string' || b.note.length > 500)) throw bad('note must be at most 500 characters');
  return { from, to, note: typeof b.note === 'string' ? b.note.trim() || null : null };
}

/**
 * Commission in whole VND, half up, computed once on a settlement's total. Rounding each ticket instead would let the
 * sum drift from the total's share (three tickets of 5,005 VND at 10% round to 501 each = 1,503, but 15,015 x 10% = 1,502).
 */
export const commissionOf = (collectedVnd: number, bps: number) => Math.floor((collectedVnd * bps + 5000) / 10_000);

export function parseUuid(v: unknown, name: string): string {
  if (typeof v !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw bad(`${name} must be a UUID`);
  return v;
}
