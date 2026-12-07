// Uploads the seeded catalog's photos to Supabase Storage (bucket `media`, public read).
// Usage: npm run seed:images   (needs SUPABASE_URL, SUPABASE_SECRET_KEY, SEED_IMAGES_DIR)
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SEED_STORES, seedImageFiles } from './seed-plan.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const BUCKET = 'media';
const dir = process.env.SEED_IMAGES_DIR ?? '../sources/Kho-anh-Vua-Ngon-Vua-Hoi';
const files = seedImageFiles(SEED_STORES);

const missing = files.filter((f) => !existsSync(join(dir, f.local)));
if (missing.length) {
  throw new Error(`missing in ${dir}:\n${missing.map((f) => f.local).join('\n')}`);
}
console.log(`found all ${files.length} files in ${dir}`);

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY are required');
const auth = { apikey: key, Authorization: `Bearer ${key}` };

// Catalog photos are public; writes stay server-side with the secret key.
const bucket = await fetch(`${url}/storage/v1/bucket`, {
  method: 'POST',
  headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    id: BUCKET,
    name: BUCKET,
    public: true,
    file_size_limit: 5 * 1024 * 1024,
    allowed_mime_types: ['image/webp'],
  }),
});
const bucketBody = await bucket.text();
if (!bucket.ok && !bucketBody.includes('already exists')) {
  throw new Error(`create bucket: ${bucket.status} ${bucketBody}`);
}

for (const f of files) {
  const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${f.key}`, {
    method: 'POST',
    headers: {
      ...auth,
      'Content-Type': 'image/webp',
      'Cache-Control': 'max-age=31536000',
      'x-upsert': 'true',
    },
    body: readFileSync(join(dir, f.local)),
  });
  if (!res.ok) throw new Error(`upload ${f.key}: ${res.status} ${await res.text()}`);
}
console.log(`uploaded ${files.length} files to ${url}/storage/v1/object/public/${BUCKET}/`);
