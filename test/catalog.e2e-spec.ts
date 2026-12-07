// Inserts its own store with listings in every state, then checks what the catalog shows.
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { setup } from '../src/setup.js';
import { addDays, vnDate } from '../src/common/vn-time.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

describe('catalog (e2e)', () => {
  let app: INestApplication;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const ids: Record<string, string> = {};

  async function listing(templateId: string, serviceDate: string, fields: Record<string, unknown> = {}) {
    const row = { quantity_total: 5, quantity_left: 5, status: 'open', start: minutes(120), ...fields };
    const { rows } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5::timestamptz + interval '1 hour', $6, now()) RETURNING id`,
      [templateId, serviceDate, row.quantity_total, row.quantity_left, row.start, row.status],
    );
    return rows[0].id as string;
  }

  async function template(storeId: string, name: string) {
    const { rows } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at)
       VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [storeId, name],
    );
    return rows[0].id as string;
  }

  async function store(slug: string, status: string) {
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, district, status, updated_at)
       VALUES ($1, $1, 'vegetarian', '1 Test', 'Quận 9', $2, now()) RETURNING id`,
      [slug, status],
    );
    return rows[0].id as string;
  }

  beforeAll(async () => {
    await db.query(`DELETE FROM stores WHERE slug LIKE 'e2e-catalog-%'`);
    const today = vnDate();
    const active = await store('e2e-catalog-active', 'ACTIVE');
    const hidden = await store('e2e-catalog-hidden', 'INACTIVE');
    // One template per listing: (template, service_date) is unique.
    ids.open = await listing(await template(active, 'open'), today);
    ids.soldOut = await listing(await template(active, 'sold out'), today, { quantity_left: 0 });
    ids.paused = await listing(await template(active, 'paused'), today, { status: 'paused' });
    ids.pastCutoff = await listing(await template(active, 'past cutoff'), today, { start: minutes(10) });
    ids.tomorrow = await listing(await template(active, 'tomorrow'), addDays(today, 1));
    ids.inactiveStore = await listing(await template(hidden, 'inactive store'), today);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await db.query(`DELETE FROM stores WHERE slug LIKE 'e2e-catalog-%'`);
    await db.end();
  });

  it("lists only bags that can still be booked today (VN time)", async () => {
    const res = await request(app.getHttpServer()).get('/catalog/bags').expect(200);
    const shown = new Set(res.body.items.map((b: { id: string }) => b.id));

    expect(res.body.date).toBe(vnDate());
    expect(shown.has(ids.open)).toBe(true);
    for (const hidden of ['soldOut', 'paused', 'pastCutoff', 'tomorrow', 'inactiveStore']) {
      expect({ hidden, shown: shown.has(ids[hidden]) }).toEqual({ hidden, shown: false });
    }
  });

  it('returns prices, pickup window, store and image URLs for each bag', async () => {
    const res = await request(app.getHttpServer()).get('/catalog/bags?category=vegetarian&q=quan 9').expect(200);
    const bag = res.body.items.find((b: { id: string }) => b.id === ids.open);

    expect(bag).toMatchObject({
      name: 'open',
      category: 'vegetarian',
      originalPrice: 80000,
      salePrice: 30000,
      quantityLeft: 5,
      store: { name: 'e2e-catalog-active', district: 'Quận 9' },
    });
    expect(new Date(bag.bookingClosesAt).getTime()).toBe(new Date(bag.pickupStart).getTime() - 15 * 60_000);
    // No photo yet: falls back to the category's default image.
    expect(bag.image.md).toMatch(/\/storage\/v1\/object\/public\/media\/defaults\/vegetarian\/md\.webp$/);
  });

  it('rejects an unknown category', async () => {
    const res = await request(app.getHttpServer()).get('/catalog/bags?category=pizza').expect(400);
    expect(res.body.code).toBe('BAD_REQUEST');
  });

  it('shows one bag with whether it can still be booked', async () => {
    const open = await request(app.getHttpServer()).get(`/catalog/bags/${ids.open}`).expect(200);
    expect(open.body).toMatchObject({ id: ids.open, available: true });

    const soldOut = await request(app.getHttpServer()).get(`/catalog/bags/${ids.soldOut}`).expect(200);
    expect(soldOut.body).toMatchObject({ id: ids.soldOut, available: false, quantityLeft: 0 });
  });

  it('hides bags of stores that are not active, and unknown ids', async () => {
    await request(app.getHttpServer()).get(`/catalog/bags/${ids.inactiveStore}`).expect(404);
    await request(app.getHttpServer()).get('/catalog/bags/00000000-0000-0000-0000-000000000000').expect(404);
    await request(app.getHttpServer()).get('/catalog/bags/not-a-uuid').expect(400);
  });
});
