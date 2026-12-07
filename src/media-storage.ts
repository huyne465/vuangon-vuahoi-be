import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';

/** Same sizes and layout as the seeded catalog: `<prefix>/{sm,md,lg}.webp`, 4:3. */
export const PHOTO_SIZES = { lg: [1600, 1200], md: [800, 600], sm: [400, 300] } as const;
const WEBP_QUALITY = 80;

export interface MediaStorage {
  /** Uploads one object to the public `media` bucket, replacing any at the key. */
  put(key: string, body: Buffer): Promise<void>;
}
/** The client, or null while SUPABASE_SECRET_KEY is not set. */
export const MEDIA_STORAGE = Symbol('MEDIA_STORAGE');

export class SupabaseMediaStorage implements MediaStorage {
  constructor(private readonly cfg: { url: string; secretKey: string }) {}

  async put(key: string, body: Buffer): Promise<void> {
    const res = await fetch(`${this.cfg.url}/storage/v1/object/media/${key}`, {
      method: 'POST',
      // New sb_secret_ keys go on `apikey` only: as a Bearer token Supabase parses them as a JWT and rejects them.
      headers: {
        apikey: this.cfg.secretKey,
        'content-type': 'image/webp',
        'cache-control': 'max-age=31536000',
        'x-upsert': 'true',
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`supabase storage responded ${res.status}`);
  }
}

export const mediaStorageProvider = {
  provide: MEDIA_STORAGE,
  useFactory: (): MediaStorage | null => {
    const cfg = loadConfig().authAdmin;
    return cfg ? new SupabaseMediaStorage(cfg) : null;
  },
};

/** The real format by magic bytes; the client's content-type is never trusted. */
export function isJpegOrPng(b: Buffer): boolean {
  const jpeg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const png = b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return jpeg || png;
}

/** EXIF-rotated, center-cropped to 4:3, metadata stripped, three WebP sizes. */
export async function renderPhoto(input: Buffer): Promise<Record<keyof typeof PHOTO_SIZES, Buffer>> {
  try {
    const out = {} as Record<keyof typeof PHOTO_SIZES, Buffer>;
    for (const [size, [w, h]] of Object.entries(PHOTO_SIZES) as [keyof typeof PHOTO_SIZES, readonly [number, number]][]) {
      // sharp strips metadata by default; rotate() applies EXIF orientation first.
      out[size] = await sharp(input).rotate().resize(w, h, { fit: 'cover', position: 'centre' }).webp({ quality: WEBP_QUALITY }).toBuffer();
    }
    return out;
  } catch {
    throw new ApiError(415, 'UNSUPPORTED_IMAGE_TYPE', 'image could not be decoded');
  }
}

/** Fresh random prefix per upload so the CDN never serves a stale photo. */
export const newPhotoPrefix = (templateId: string) => `templates/${templateId}/${randomBytes(8).toString('hex')}`;
