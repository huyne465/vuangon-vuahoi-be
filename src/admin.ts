import { ApiError } from './common/api-error.js';
import { Category, ReservationStatus, StoreRole, StoreStatus } from './generated/prisma/enums.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const bad = (message: string) => new ApiError(400, 'BAD_REQUEST', message);
const obj = (body: unknown) => (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;

function oneOf<T extends string>(values: Record<string, T>, v: unknown, name: string): T {
  if (typeof v !== 'string' || !(Object.values(values) as string[]).includes(v))
    throw bad(`${name} must be one of: ${Object.values(values).join(', ')}`);
  return v as T;
}

function text(v: unknown, name: string, max: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > max) throw bad(`${name} must be 1-${max} characters`);
  return s;
}

/** Optional free text: a string up to `max` characters, or null / empty to clear it. */
function optText(v: unknown, name: string, max: number): string | null {
  if (v === null) return null;
  if (typeof v !== 'string' || v.trim().length > max) throw bad(`${name} must be at most ${max} characters or null`);
  return v.trim() || null;
}

export function coord(v: unknown, name: string, limit: number): number | null {
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > limit) throw bad(`${name} must be a number within ±${limit} or null`);
  return v;
}

export function bps(v: unknown): number {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 10_000) throw bad('commissionBps must be a whole number from 0 to 10000');
  return v as number;
}

export interface StoreCreate {
  name: string;
  slug: string;
  category: Category;
  address: string;
  description?: string | null;
  district?: string | null;
  lat?: number | null;
  lng?: number | null;
  commissionBps?: number;
}
export type StorePatch = Partial<Omit<StoreCreate, 'slug'>> & { status?: StoreStatus };

/** `POST /admin/stores`: name, slug, category and address are required; the store starts as DRAFT. */
export function parseStoreCreate(body: unknown): StoreCreate {
  const b = obj(body);
  const slug = typeof b.slug === 'string' ? b.slug.trim() : '';
  if (!SLUG.test(slug) || slug.length > 60) throw bad('slug must be lowercase letters, digits and dashes (max 60)');
  return {
    slug,
    name: text(b.name, 'name', 100),
    category: oneOf(Category, b.category, 'category'),
    address: text(b.address, 'address', 200),
    ...optionalFields(b),
  };
}

function optionalFields(b: Record<string, unknown>) {
  const out: Pick<StoreCreate, 'description' | 'district' | 'lat' | 'lng' | 'commissionBps'> = {};
  if (b.description !== undefined) out.description = optText(b.description, 'description', 1000);
  if (b.district !== undefined) out.district = optText(b.district, 'district', 60);
  if (b.lat !== undefined) out.lat = coord(b.lat, 'lat', 90);
  if (b.lng !== undefined) out.lng = coord(b.lng, 'lng', 180);
  if (b.commissionBps !== undefined) out.commissionBps = bps(b.commissionBps);
  return out;
}

/** `PATCH /admin/stores/:id`: only the fields sent change; the slug is fixed once created. */
export function parseStorePatch(body: unknown): StorePatch {
  const b = obj(body);
  const out: StorePatch = optionalFields(b);
  if (b.name !== undefined) out.name = text(b.name, 'name', 100);
  if (b.category !== undefined) out.category = oneOf(Category, b.category, 'category');
  if (b.address !== undefined) out.address = text(b.address, 'address', 200);
  if (b.status !== undefined) out.status = oneOf(StoreStatus, b.status, 'status');
  if (Object.keys(out).length === 0) throw bad('nothing to update');
  return out;
}

export function parseStoreQuery(q: Record<string, unknown>): { q?: string; status?: StoreStatus } {
  const out: { q?: string; status?: StoreStatus } = {};
  if (q.q !== undefined) {
    if (typeof q.q !== 'string' || q.q.length > 100) throw bad('q must be at most 100 characters');
    if (q.q.trim()) out.q = q.q.trim();
  }
  if (q.status !== undefined && q.status !== '') out.status = oneOf(StoreStatus, q.status, 'status');
  return out;
}

export function parseMember(body: unknown): { email: string; role: StoreRole } {
  const b = obj(body);
  const email = typeof b.email === 'string' ? b.email.trim() : '';
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) throw bad('email is not valid');
  return { email, role: oneOf(StoreRole, b.role, 'role') };
}

export interface ReservationQuery {
  date?: string;
  storeId?: string;
  status?: ReservationStatus;
  code?: string;
  limit: number;
  cursor?: { at: string; id: string };
}

export function parseDate(v: unknown, name = 'date'): string | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || !DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v)
    throw bad(`${name} must be a real date as YYYY-MM-DD`);
  return v;
}

// The cursor is the last row's created_at (as Postgres prints it, microseconds intact) and id, base64url-encoded.
export const encodeCursor = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString('base64url');

export function decodeCursor(v: string): { at: string; id: string } {
  try {
    const [at, id] = JSON.parse(Buffer.from(v, 'base64url').toString()) as unknown[];
    if (typeof at === 'string' && typeof id === 'string' && UUID.test(id) && !Number.isNaN(Date.parse(at))) return { at, id };
  } catch {
    // falls through to the error below
  }
  throw bad('cursor is not valid');
}

export const MAX_PAGE = 100;

export function parseReservationQuery(q: Record<string, unknown>): ReservationQuery {
  const out: ReservationQuery = { limit: 50, date: parseDate(q.date) };
  if (q.storeId !== undefined && q.storeId !== '') {
    if (typeof q.storeId !== 'string' || !UUID.test(q.storeId)) throw bad('storeId must be a UUID');
    out.storeId = q.storeId;
  }
  if (q.status !== undefined && q.status !== '') out.status = oneOf(ReservationStatus, q.status, 'status');
  if (q.code !== undefined && q.code !== '') {
    if (typeof q.code !== 'string' || q.code.length > 20) throw bad('code must be at most 20 characters');
    out.code = q.code.trim().toUpperCase();
  }
  if (q.limit !== undefined && q.limit !== '') {
    const n = Number(q.limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE) throw bad(`limit must be a whole number from 1 to ${MAX_PAGE}`);
    out.limit = n;
  }
  if (q.cursor !== undefined && q.cursor !== '') {
    if (typeof q.cursor !== 'string') throw bad('cursor is not valid');
    out.cursor = decodeCursor(q.cursor);
  }
  return out;
}
