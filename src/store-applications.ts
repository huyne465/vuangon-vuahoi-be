import { randomBytes } from 'node:crypto';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';
import { Category } from './generated/prisma/enums.js';
import { SupabaseIssueStorage, type IssueStorage } from './issues.js';

export const APPLICATION_BUCKET = 'store-applications';
export const APPLICATION_STORAGE = Symbol('APPLICATION_STORAGE');
export const MAX_APPLICATION_PHOTOS = 3;
export const MAX_NOTE = 500;
export const STATUSES = ['pending', 'approved', 'rejected'] as const;
const ONE_HOUR = 3600;

/** The private `store-applications` bucket: issue-photos' client plus a read, used to copy the cover on approval. */
export interface ApplicationStorage extends IssueStorage {
  get(key: string): Promise<Buffer>;
}

export class SupabaseApplicationStorage extends SupabaseIssueStorage implements ApplicationStorage {
  constructor(cfg: { url: string; secretKey: string }) {
    super(cfg, APPLICATION_BUCKET, ONE_HOUR);
  }

  async get(key: string): Promise<Buffer> {
    const res = await fetch(`${this.cfg.url}/storage/v1/object/${APPLICATION_BUCKET}/${key}`, {
      headers: { apikey: this.cfg.secretKey },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`supabase storage responded ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

export const applicationStorageProvider = {
  provide: APPLICATION_STORAGE,
  useFactory: (): ApplicationStorage | null => {
    const cfg = loadConfig().authAdmin;
    return cfg ? new SupabaseApplicationStorage(cfg) : null;
  },
};

const bad = (message: string) => new ApiError(400, 'BAD_REQUEST', message);

function req(v: unknown, name: string, min: number, max: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min || s.length > max) throw bad(`${name} must be ${min}-${max} characters`);
  return s;
}

export interface ApplicationInput {
  name: string;
  category: Category;
  address: string;
  district: string | null;
  phone: string;
  description: string | null;
  taxCode: string;
}

/** The text fields of `POST /me/store-applications`. */
export function parseApplication(body: unknown): ApplicationInput {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b.category !== 'string' || !(Object.values(Category) as string[]).includes(b.category))
    throw bad(`category must be one of: ${Object.values(Category).join(', ')}`);
  const phone = typeof b.phone === 'string' ? b.phone.replace(/[\s.\-()]/g, '') : '';
  if (!/^\+?\d{9,11}$/.test(phone)) throw bad('phone must be 9-11 digits');
  const opt = (v: unknown, name: string, max: number) => (v === undefined || v === '' ? null : req(v, name, 1, max));
  return {
    name: req(b.name, 'name', 2, 100),
    category: b.category as Category,
    address: req(b.address, 'address', 5, 200),
    district: opt(b.district, 'district', 60),
    phone,
    description: opt(b.description, 'description', 1000),
    taxCode: req(b.taxCode, 'taxCode', 5, 30),
  };
}

export function parseRejectNote(body: unknown): string {
  return req((body as Record<string, unknown> | null)?.note, 'note', 1, MAX_NOTE);
}

const isWebp = (b: Buffer) => b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP';
export const isAcceptedPhoto = (b: Buffer, isJpegOrPng: (b: Buffer) => boolean) => isJpegOrPng(b) || isWebp(b);

/** Lowercase, no Vietnamese diacritics, dashes, max 55 characters, plus `-xxxx` of random [a-z0-9]. */
export function storeSlug(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 55)
    .replace(/-+$/, '');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const rand = Array.from(randomBytes(4), (n) => alphabet[n % alphabet.length]).join('');
  return base ? `${base}-${rand}` : `quan-${rand}`;
}
