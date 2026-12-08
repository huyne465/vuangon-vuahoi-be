import sharp from 'sharp';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';

/** A report is accepted until this long after pickup. */
export const ISSUE_WINDOW_MS = 2 * 60 * 60_000;
export const MAX_DESCRIPTION = 1000;
export const MAX_NOTE = 500;
export const ISSUE_BUCKET = 'issue-photos';
export const ISSUE_STORAGE = Symbol('ISSUE_STORAGE');
const SIGNED_URL_SECONDS = 600;

/** The private `issue-photos` bucket. */
export interface IssueStorage {
  put(key: string, body: Buffer): Promise<void>;
  /** A short-lived URL to read one object. */
  signedUrl(key: string): Promise<string | null>;
}

/**
 * Supabase Storage, private bucket. Like the public `media` bucket (created by `npm run seed:images` through the
 * Storage API), it is created through the API, here on first use, so nobody has to remember a setup step.
 */
export class SupabaseIssueStorage implements IssueStorage {
  private bucketReady: Promise<void> | null = null;
  constructor(
    protected readonly cfg: { url: string; secretKey: string },
    protected readonly bucket: string = ISSUE_BUCKET,
    private readonly signedSeconds: number = SIGNED_URL_SECONDS,
  ) {}

  private get headers() {
    return { apikey: this.cfg.secretKey }; // sb_secret_ keys go on `apikey` only
  }

  private ensureBucket(): Promise<void> {
    this.bucketReady ??= (async () => {
      const res = await fetch(`${this.cfg.url}/storage/v1/bucket`, {
        method: 'POST',
        headers: { ...this.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ id: this.bucket, name: this.bucket, public: false, file_size_limit: 5 * 1024 * 1024, allowed_mime_types: ['image/webp'] }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok && !(await res.text()).includes('already exists')) throw new Error(`create bucket responded ${res.status}`);
    })().catch((e) => {
      this.bucketReady = null; // retry on the next upload
      throw e;
    });
    return this.bucketReady;
  }

  async put(key: string, body: Buffer): Promise<void> {
    await this.ensureBucket();
    const res = await fetch(`${this.cfg.url}/storage/v1/object/${this.bucket}/${key}`, {
      method: 'POST',
      headers: { ...this.headers, 'content-type': 'image/webp' },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`supabase storage responded ${res.status}`);
  }

  async signedUrl(key: string): Promise<string | null> {
    const res = await fetch(`${this.cfg.url}/storage/v1/object/sign/${this.bucket}/${key}`, {
      method: 'POST',
      headers: { ...this.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ expiresIn: this.signedSeconds }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const { signedURL } = (await res.json()) as { signedURL?: string };
    return signedURL ? `${this.cfg.url}/storage/v1${signedURL}` : null;
  }
}

/** The client, or null while SUPABASE_SECRET_KEY is not set. */
export const issueStorageProvider = {
  provide: ISSUE_STORAGE,
  useFactory: (): IssueStorage | null => {
    const cfg = loadConfig().authAdmin;
    return cfg ? new SupabaseIssueStorage(cfg) : null;
  },
};

function text(v: unknown, field: string, max: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > max) throw new ApiError(400, 'BAD_REQUEST', `${field} is required (1-${max} characters)`);
  return s;
}
export const parseDescription = (v: unknown) => text(v, 'description', MAX_DESCRIPTION);
export const parseNote = (body: unknown) => text((body as Record<string, unknown> | null)?.note, 'note', MAX_NOTE);

/** Max 1600 px on the long side, EXIF-rotated, metadata stripped, WebP. */
export async function renderIssuePhoto(input: Buffer): Promise<Buffer> {
  try {
    return await sharp(input).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
  } catch {
    throw new ApiError(400, 'BAD_PHOTO', 'the photo could not be decoded');
  }
}
