import { ApiError } from './common/api-error.js';
import { Category, type ListingStatus } from './generated/prisma/enums.js';

/** Booking closes this long before pickup starts. */
export const BOOKING_CUTOFF_MS = 15 * 60_000;

/** Open and before the cutoff, stock aside: booking checks stock separately, atomically. */
export function isOnSale(listing: { status: ListingStatus; pickupStart: Date }, now: Date): boolean {
  return listing.status === 'open' && now.getTime() < listing.pickupStart.getTime() - BOOKING_CUTOFF_MS;
}

/** The one rule for "can this bag still be booked right now". List and detail both use it. */
export function isBookable(
  listing: { status: ListingStatus; quantityLeft: number; pickupStart: Date },
  now: Date,
): boolean {
  return listing.quantityLeft > 0 && isOnSale(listing, now);
}

export interface BagDto {
  id: string;
  name: string;
  description: string | null;
  allergens: string | null;
  category: Category;
  /** Whole VND. */
  originalPrice: number;
  salePrice: number;
  quantityLeft: number;
  pickupStart: string;
  pickupEnd: string;
  bookingClosesAt: string;
  image: { sm: string; md: string; lg: string };
  store: {
    id: string;
    slug: string;
    name: string;
    address: string;
    district: string | null;
    lat: number | null;
    lng: number | null;
  };
}

export interface ListingRow {
  id: string;
  status: ListingStatus;
  quantityLeft: number;
  pickupStart: Date;
  pickupEnd: Date;
  template: {
    name: string;
    description: string | null;
    allergens: string | null;
    originalPrice: number;
    salePrice: number;
    imagePath: string | null;
    store: {
      id: string;
      slug: string;
      name: string;
      category: Category;
      address: string;
      district: string | null;
      lat: number | null;
      lng: number | null;
    };
  };
}

/** `mediaUrl` = public URL of the storage bucket; a bag without a photo gets its category's default. */
export function toBagDto(row: ListingRow, mediaUrl: string): BagDto {
  const { template: t } = row;
  const prefix = `${mediaUrl}/${t.imagePath ?? `defaults/${t.store.category}`}`;
  const { category, ...store } = t.store;
  return {
    id: row.id,
    name: t.name,
    description: t.description,
    allergens: t.allergens,
    category,
    originalPrice: t.originalPrice,
    salePrice: t.salePrice,
    quantityLeft: row.quantityLeft,
    pickupStart: row.pickupStart.toISOString(),
    pickupEnd: row.pickupEnd.toISOString(),
    bookingClosesAt: new Date(row.pickupStart.getTime() - BOOKING_CUTOFF_MS).toISOString(),
    image: { sm: `${prefix}/sm.webp`, md: `${prefix}/md.webp`, lg: `${prefix}/lg.webp` },
    store,
  };
}

const SORTS = ['price_asc', 'price_desc'] as const;

export interface BagQuery {
  category?: Category;
  sort?: (typeof SORTS)[number];
  q?: string;
}

export function parseBagQuery(raw: Record<string, unknown>): BagQuery {
  const query: BagQuery = {};
  const { category, sort, q } = raw;
  if (category !== undefined) {
    if (!Object.values(Category).includes(category as Category))
      throw new ApiError(400, 'BAD_REQUEST', `category must be one of ${Object.values(Category).join(', ')}`);
    query.category = category as Category;
  }
  if (sort !== undefined) {
    if (!SORTS.includes(sort as BagQuery['sort'] & string))
      throw new ApiError(400, 'BAD_REQUEST', `sort must be one of ${SORTS.join(', ')}`);
    query.sort = sort as BagQuery['sort'];
  }
  if (q !== undefined) {
    if (typeof q !== 'string' || q.length > 100) throw new ApiError(400, 'BAD_REQUEST', 'q must be at most 100 characters');
    if (q.trim()) query.q = q.trim();
  }
  return query;
}

/** "Bánh mì Đà Lạt" → "banh mi da lat", so a search typed without accents still matches. */
export const fold = (s: string) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();

// ponytail: filters in memory; one day's catalog is a few hundred bags at most. Move to SQL past that.
export function filterBags(bags: BagDto[], query: BagQuery): BagDto[] {
  const needle = query.q ? fold(query.q) : '';
  const shown = bags.filter(
    (b) =>
      (!query.category || b.category === query.category) &&
      (!needle || fold(`${b.name} ${b.store.name} ${b.store.district ?? ''}`).includes(needle)),
  );
  const byPickup = (a: BagDto, b: BagDto) => a.pickupStart.localeCompare(b.pickupStart);
  if (query.sort === 'price_asc') return shown.sort((a, b) => a.salePrice - b.salePrice || byPickup(a, b));
  if (query.sort === 'price_desc') return shown.sort((a, b) => b.salePrice - a.salePrice || byPickup(a, b));
  return shown.sort(byPickup);
}
