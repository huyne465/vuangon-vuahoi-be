// Bag templates and photos against a real Postgres; photos go to a fake storage and are decoded here to check them.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { MEDIA_STORAGE, type MediaStorage } from '../src/media-storage.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

class FakeStorage implements MediaStorage {
  puts = new Map<string, Buffer>();
  fail = false;
  async put(key: string, body: Buffer) {
    if (this.fail) throw new Error('storage down');
    this.puts.set(key, body);
  }
}

describe('bag templates (e2e)', () => {
  let app: INestApplication;
  let noStorage: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const storage = new FakeStorage();
  const owner = randomUUID();
  const staff = randomUUID();
  let storeId: string;
  let otherStoreId: string;

  const as = async (user: string) => `Bearer ${await token(user)}`;
  const base = () => `/store/${storeId}/templates`;
  const create = async (body: object) => request(app.getHttpServer()).post(base()).set('Authorization', await as(owner)).send(body);

  async function build(store: MediaStorage | null, jwks: unknown) {
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS).useValue(jwks)
      .overrideProvider(MEDIA_STORAGE).useValue(store)
      .compile();
    const built = setup(ref.createNestApplication());
    await built.init();
    return built;
  }

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at)
       SELECT 'e2e-templates-' || n || '-' || $1, 'Quán mẫu ' || n, 'bakery', '1 Test', 'DRAFT', now()
       FROM generate_series(1, 2) n ORDER BY n RETURNING id`,
      [owner],
    );
    [storeId, otherStoreId] = rows.map((r) => r.id);
    await db.query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'staff')`, [storeId, owner, staff]);
    app = await build(storage, auth.jwks);
    noStorage = await build(null, auth.jwks);
  });

  afterAll(async () => {
    await app.close();
    await noStorage.close();
    await db.query('DELETE FROM store_members WHERE user_id = ANY($1)', [[owner, staff]]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [[storeId, otherStoreId]]); // cascades templates
    await db.end();
  });

  it('owners create and edit templates; staff only read them', async () => {
    const res = await create({ name: '  Túi bánh ngọt ', originalPrice: 90000, salePrice: 35000, allergens: 'trứng, sữa' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Túi bánh ngọt', salePrice: 35000, archived: false, hasPhoto: false });
    expect(res.body.image.md).toMatch(/\/defaults\/bakery\/md\.webp$/);

    const edited = await request(app.getHttpServer()).patch(`${base()}/${res.body.id}`).set('Authorization', await as(owner))
      .send({ salePrice: 30000, description: 'Bánh mì, bánh ngọt còn lại' }).expect(200);
    expect(edited.body).toMatchObject({ name: 'Túi bánh ngọt', originalPrice: 90000, salePrice: 30000, description: 'Bánh mì, bánh ngọt còn lại' });

    const list = await request(app.getHttpServer()).get(base()).set('Authorization', await as(staff)).expect(200);
    expect(list.body.items.map((t: { id: string }) => t.id)).toContain(res.body.id);
    const forbidden = await request(app.getHttpServer()).post(base()).set('Authorization', await as(staff)).send({ name: 'x', originalPrice: 2, salePrice: 1 });
    expect([forbidden.status, forbidden.body.code]).toEqual([403, 'FORBIDDEN']);
    await request(app.getHttpServer()).patch(`${base()}/${res.body.id}`).set('Authorization', await as(staff)).send({ salePrice: 1 }).expect(403);
  });

  it('validates names and prices; a name is unique within a store', async () => {
    for (const body of [
      { originalPrice: 1000, salePrice: 500 },
      { name: ' ', originalPrice: 1000, salePrice: 500 },
      { name: 'x'.repeat(81), originalPrice: 1000, salePrice: 500 },
      { name: 'a', originalPrice: 1000, salePrice: 1500 },
      { name: 'a', originalPrice: 1000, salePrice: 0 },
      { name: 'a', originalPrice: 10.5, salePrice: 5 },
      { name: 'a', originalPrice: 3_000_000, salePrice: 5 },
    ]) {
      const res = await create(body);
      expect({ body, status: res.status, code: res.body.code }).toEqual({ body, status: 400, code: 'BAD_REQUEST' });
    }
    expect((await create({ name: 'Túi trùng', originalPrice: 50000, salePrice: 20000 })).status).toBe(201);
    const dup = await create({ name: 'Túi trùng', originalPrice: 60000, salePrice: 25000 });
    expect([dup.status, dup.body.code]).toEqual([409, 'TEMPLATE_NAME_CONFLICT']);
  });

  it('archive and unarchive; another store’s template is not found', async () => {
    const { body: t } = await create({ name: 'Túi lưu trữ', originalPrice: 50000, salePrice: 20000 });
    const archived = await request(app.getHttpServer()).post(`${base()}/${t.id}/archive`).set('Authorization', await as(owner)).expect(200);
    expect(archived.body.archived).toBe(true);
    await request(app.getHttpServer()).post(`${base()}/${t.id}/unarchive`).set('Authorization', await as(owner)).expect(200);

    const { rows } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, 'Của quán khác', 50000, 20000, now()) RETURNING id`,
      [otherStoreId],
    );
    await request(app.getHttpServer()).patch(`${base()}/${rows[0].id}`).set('Authorization', await as(owner)).send({ salePrice: 1 }).expect(404);
  });

  it('a JPEG or PNG becomes exactly three 4:3 WebP files at the catalog sizes, under a fresh path', async () => {
    const { body: t } = await create({ name: 'Túi có ảnh', originalPrice: 80000, salePrice: 30000 });
    for (const file of ['bag.jpg', 'bag.png']) {
      storage.puts.clear();
      const res = await request(app.getHttpServer()).put(`${base()}/${t.id}/photo`).set('Authorization', await as(owner))
        .attach('photo', fixture(file), file).expect(200);

      expect([...storage.puts.keys()].map((k) => k.split('/').pop() ?? '').sort((a, b) => a.localeCompare(b))).toEqual(['lg.webp', 'md.webp', 'sm.webp']);
      const sizes = await Promise.all([...storage.puts.entries()].map(async ([k, b]) => {
        const meta = await sharp(b).metadata();
        return [k.split('/').pop(), meta.format, meta.width, meta.height, meta.exif === undefined];
      }));
      expect(sizes.sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
        ['lg.webp', 'webp', 1600, 1200, true],
        ['md.webp', 'webp', 800, 600, true],
        ['sm.webp', 'webp', 400, 300, true],
      ]);
      const prefix = [...storage.puts.keys()][0]!.replace(/\/[a-z]+\.webp$/, '');
      expect(res.body.hasPhoto).toBe(true);
      expect(res.body.image.md).toMatch(new RegExp(`/${prefix}/md\\.webp$`));
    }
  });

  it('refuses other files, oversized photos, and answers 503 without storage', async () => {
    const { body: t } = await create({ name: 'Túi ảnh lỗi', originalPrice: 80000, salePrice: 30000 });
    const url = `${base()}/${t.id}/photo`;
    const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
    const notImage = await request(app.getHttpServer()).put(url).set('Authorization', await as(owner)).attach('photo', gif, 'x.jpg');
    expect([notImage.status, notImage.body.code]).toEqual([415, 'UNSUPPORTED_IMAGE_TYPE']);

    const big = Buffer.concat([fixture('bag.jpg'), Buffer.alloc(5 * 1024 * 1024)]);
    const tooBig = await request(app.getHttpServer()).put(url).set('Authorization', await as(owner)).attach('photo', big, 'big.jpg');
    expect([tooBig.status, tooBig.body.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);

    await request(app.getHttpServer()).put(url).set('Authorization', await as(owner)).expect(400); // no file
    const off = await request(noStorage.getHttpServer()).put(url).set('Authorization', await as(owner)).attach('photo', fixture('bag.jpg'), 'bag.jpg');
    expect([off.status, off.body.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
    await request(app.getHttpServer()).put(url).set('Authorization', await as(staff)).attach('photo', fixture('bag.jpg'), 'bag.jpg').expect(403);

    storage.fail = true;
    const down = await request(app.getHttpServer()).put(url).set('Authorization', await as(owner)).attach('photo', fixture('bag.jpg'), 'bag.jpg');
    storage.fail = false;
    expect(down.status).toBe(503);
    const after = await request(app.getHttpServer()).get(base()).set('Authorization', await as(owner));
    expect(after.body.items.find((x: { id: string }) => x.id === t.id).hasPhoto).toBe(false); // nothing half-linked
  });
});
