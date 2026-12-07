import { BOOKING_CUTOFF_MS } from './catalog.js';
import { ApiError } from './common/api-error.js';
import { addDays, vnAt, vnDate } from './common/vn-time.js';

const bad = (message: string) => new ApiError(400, 'BAD_REQUEST', message);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Most bags one listing may offer: far above a real day, low enough to catch a typo. */
export const MAX_LISTING_QUANTITY = 200;
/** How far ahead a store may schedule. */
export const MAX_DAYS_AHEAD = 30;

/** A YYYY-MM-DD that exists, or `fallback` when absent. */
export function parseDay(v: unknown, field: string, fallback: string): string {
  if (v === undefined || v === null) return fallback;
  if (
    typeof v !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v
  )
    throw bad(`${field} must be a date YYYY-MM-DD`);
  return v;
}

/** A day a store may sell on: today (VN) up to MAX_DAYS_AHEAD. */
export function parseSellDay(v: unknown, field: string, now: Date): string {
  const today = vnDate(now);
  const day = parseDay(v, field, today);
  if (day < today || day > addDays(today, MAX_DAYS_AHEAD))
    throw bad(`${field} must be from today to ${MAX_DAYS_AHEAD} days ahead`);
  return day;
}

function quantity(v: unknown): number {
  if (
    !Number.isInteger(v) ||
    (v as number) < 1 ||
    (v as number) > MAX_LISTING_QUANTITY
  )
    throw bad(
      `quantity must be a whole number from 1 to ${MAX_LISTING_QUANTITY}`,
    );
  return v as number;
}

function time(v: unknown, field: string, date: string): Date {
  if (typeof v !== 'string' || !HHMM.test(v))
    throw bad(`${field} must be a time HH:mm (Vietnam)`);
  return vnAt(date, v);
}

/** The window must end after it starts, and start late enough that booking is still open. */
function checkWindow(start: Date, end: Date, now: Date) {
  if (end <= start) throw bad('pickupEnd must be after pickupStart');
  if (start.getTime() - BOOKING_CUTOFF_MS <= now.getTime())
    throw bad(
      'pickupStart must be more than 15 minutes from now, or nobody could book it',
    );
}

export interface ListingCreate {
  templateId: string;
  date: string;
  quantity: number;
  pickupStart: Date;
  pickupEnd: Date;
}

export function parseListingCreate(body: unknown, now: Date): ListingCreate {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<
    string,
    unknown
  >;
  if (typeof b.templateId !== 'string' || !UUID.test(b.templateId))
    throw bad('templateId must be a bag template id');
  const date = parseSellDay(b.date, 'date', now);
  const out = {
    templateId: b.templateId,
    date,
    quantity: quantity(b.quantity),
    pickupStart: time(b.pickupStart, 'pickupStart', date),
    pickupEnd: time(b.pickupEnd, 'pickupEnd', date),
  };
  checkWindow(out.pickupStart, out.pickupEnd, now);
  return out;
}

/** A PATCH: a new quantity and/or a new window (null = unchanged). Times are on the listing's own day. */
export function parseListingPatch(
  body: unknown,
  listing: { serviceDate: string; pickupStart: Date; pickupEnd: Date },
  now: Date,
): {
  quantity: number | null;
  pickupStart: Date | null;
  pickupEnd: Date | null;
} {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<
    string,
    unknown
  >;
  const has = (k: string) => b[k] !== undefined;
  if (!has('quantity') && !has('pickupStart') && !has('pickupEnd'))
    throw bad('nothing to change: send quantity, pickupStart or pickupEnd');
  const q = has('quantity') ? quantity(b.quantity) : null;
  if (!has('pickupStart') && !has('pickupEnd'))
    return { quantity: q, pickupStart: null, pickupEnd: null };
  const start = has('pickupStart')
    ? time(b.pickupStart, 'pickupStart', listing.serviceDate)
    : listing.pickupStart;
  const end = has('pickupEnd')
    ? time(b.pickupEnd, 'pickupEnd', listing.serviceDate)
    : listing.pickupEnd;
  checkWindow(start, end, now);
  return { quantity: q, pickupStart: start, pickupEnd: end };
}
