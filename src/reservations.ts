import { randomBytes } from 'node:crypto';
import { ApiError } from './common/api-error.js';
import { toBagDto, type ListingRow } from './catalog.js';

/** Bags in one booking. There is no daily limit: only the store's stock. */
export const MAX_BAGS_PER_BOOKING = 3;

/** How long an unpaid ticket keeps its bags. */
export const HOLD_MINUTES = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PaymentMethod = 'online' | 'cash';

export function parseReservationRequest(body: unknown): { listingId: string; quantity: number; paymentMethod?: PaymentMethod } {
  const { listingId, quantity, paymentMethod } = (body ?? {}) as Record<string, unknown>;
  if (typeof listingId !== 'string' || !UUID.test(listingId)) throw new ApiError(400, 'BAD_REQUEST', 'listingId must be a UUID');
  if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > MAX_BAGS_PER_BOOKING)
    throw new ApiError(400, 'BAD_REQUEST', `quantity must be a whole number from 1 to ${MAX_BAGS_PER_BOOKING}`);
  if (paymentMethod !== undefined && paymentMethod !== 'online' && paymentMethod !== 'cash')
    throw new ApiError(400, 'BAD_REQUEST', "paymentMethod must be 'online' or 'cash'");
  return { listingId, quantity: quantity as number, paymentMethod };
}

/** The app sends a fresh UUID per booking and reuses it when retrying. */
export function parseIdempotencyKey(header: unknown): string {
  if (typeof header !== 'string' || !/^[\x21-\x7e]{1,100}$/.test(header))
    throw new ApiError(400, 'BAD_REQUEST', 'Idempotency-Key header is required (1-100 visible ASCII characters)');
  return header;
}

// 32 symbols without 0/O/1/I, so a code read aloud or typed at the counter is unambiguous.
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

// ponytail: random and globally unique (DB constraint); a clash (~1 in 10^12 per pair) fails that booking with a 500.
// Retry on the unique violation if volume ever makes that plausible.
export function newCode(): string {
  return Array.from(randomBytes(8), (b) => CODE_ALPHABET[b & 31]).join('');
}

export const newQrToken = () => randomBytes(32).toString('base64url');

export interface ReservationRow {
  id: string;
  code: string;
  qrToken: string;
  status: string;
  quantity: number;
  unitPrice: number;
  createdAt: Date;
  cancelledAt: Date | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  pickedUpAt: Date | null;
  pickedUpQuantity: number | null;
  holdExpiresAt: Date | null;
  paymentMethod: string;
  /** Include `issue` in the query so lists need no extra round trips. */
  issue?: { status: string; adminNote: string | null } | null;
  listing: ListingRow;
}

export function toReservationDto(r: ReservationRow, mediaUrl: string) {
  const bag = toBagDto(r.listing, mediaUrl);
  return {
    id: r.id,
    code: r.code,
    /** What the ticket's QR encodes; null once it can no longer be picked up. */
    qrToken: r.status === 'reserved' ? r.qrToken : null,
    status: r.status,
    quantity: r.quantity,
    /** `online` (VNPay) | `cash` (paid at the counter). */
    paymentMethod: r.paymentMethod,
    /** Whole VND, paid at the store. */
    unitPrice: r.unitPrice,
    totalPrice: r.unitPrice * r.quantity,
    pickupStart: bag.pickupStart,
    pickupEnd: bag.pickupEnd,
    createdAt: r.createdAt.toISOString(),
    cancelledAt: r.cancelledAt?.toISOString() ?? null,
    /** `buyer` | `store` | `system` (null for older tickets). */
    cancelledBy: r.cancelledBy,
    /** When the store cancelled: `sold_out` | `closed` | `other`. */
    cancelReason: r.cancelReason,
    pickedUpAt: r.pickedUpAt?.toISOString() ?? null,
    pickedUpQuantity: r.pickedUpQuantity,
    /** While `pending_payment`: when the bags go back on sale. */
    holdExpiresAt: r.holdExpiresAt?.toISOString() ?? null,
    /** The buyer's faulty-bag report, if any; `note` is the admin's reason when rejected. */
    issue: r.issue ? { status: r.issue.status, note: r.issue.status === 'rejected' ? r.issue.adminNote : null } : null,
    bag: { id: bag.id, name: bag.name, image: bag.image },
    store: bag.store,
  };
}
