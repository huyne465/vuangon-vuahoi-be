// Books and cancels against a real Postgres: stock, the daily limit and retries are enforced in transactions.
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

describe('reservations (e2e)', () => {
  let app: INestApplication;
  let token: (userId: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const tokens = new Map<string, string>();
  let storeId: string;

  async function user(withProfile = true) {
    const id = randomUUID();
    tokens.set(id, await token(id));
    if (withProfile) {
      await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'An', '+84912345678', now())`, [id]);
    }
    return id;
  }

  /** A listing of its own (one per template and day), 30.000đ, pickup in 2 hours. */
  async function listing(fields: { left?: number; status?: string; start?: Date } = {}) {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at)
       VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [storeId, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
       VALUES ($1, $2, 5, $3, $4, $4::timestamptz + interval '1 hour', $5, now()) RETURNING id`,
      [t.id, vnDate(), fields.left ?? 5, fields.start ?? minutes(120), fields.status ?? 'open'],
    );
    return l.id as string;
  }

  const left = async (listingId: string) =>
    (await db.query('SELECT quantity_left FROM bag_listings WHERE id = $1', [listingId])).rows[0].quantity_left;

  function reserve(userId: string, body: object, key: string | null = randomUUID()) {
    const req = request(app.getHttpServer()).post('/reservations').set('Authorization', `Bearer ${tokens.get(userId)}`);
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  }

  const as = (userId: string) => ({
    get: (path: string) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${tokens.get(userId)}`),
    cancel: (id: string) =>
      request(app.getHttpServer()).post(`/me/reservations/${id}/cancel`).set('Authorization', `Bearer ${tokens.get(userId)}`),
  });

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, district, status, updated_at)
       VALUES ('e2e-reservations', 'Quán Thử', 'bakery', '1 Test', 'Quận 1', 'ACTIVE', now())
       ON CONFLICT (slug) DO UPDATE SET status = 'ACTIVE' RETURNING id`,
    );
    storeId = rows[0].id;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(auth.jwks).compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    const users = [...tokens.keys()];
    await db.query('DELETE FROM reservations WHERE user_id = ANY($1)', [users]);
    await db.query('DELETE FROM profiles WHERE id = ANY($1)', [users]);
    await db.query(`DELETE FROM stores WHERE slug = 'e2e-reservations'`);
    await db.end();
  });

  it('holds the bags and returns the ticket', async () => {
    const listingId = await listing();
    const res = await reserve(await user(), { listingId, quantity: 2 }).expect(201);

    expect(res.body).toMatchObject({
      status: 'reserved',
      quantity: 2,
      unitPrice: 30000,
      totalPrice: 60000,
      bag: { id: listingId },
      store: { name: 'Quán Thử', address: '1 Test' },
    });
    expect(res.body.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    expect(res.body.qrToken).toMatch(/^[\w-]{43}$/); // the ticket's QR, shown right away
    expect(await left(listingId)).toBe(3);
  });

  it('asks for a name and phone number first', async () => {
    const listingId = await listing();
    const res = await reserve(await user(false), { listingId, quantity: 1 }).expect(409);

    expect(res.body.code).toBe('PROFILE_REQUIRED');
    expect(await left(listingId)).toBe(5);
  });

  it('a retry with the same key returns the same ticket and takes no more bags', async () => {
    const [listingId, an, key] = [await listing(), await user(), randomUUID()];
    const first = await reserve(an, { listingId, quantity: 1 }, key).expect(201);
    const retry = await reserve(an, { listingId, quantity: 1 }, key).expect(200);

    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body.code).toBe(first.body.code);
    expect(await left(listingId)).toBe(4);
  });

  it('a double tap (same key, at once) books once', async () => {
    const [listingId, an, key] = [await listing(), await user(), randomUUID()];
    const [a, b] = await Promise.all([1, 2].map(() => reserve(an, { listingId, quantity: 1 }, key)));

    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await left(listingId)).toBe(4);
  });

  it('refuses a key reused for a different booking', async () => {
    const [listingId, an, key] = [await listing(), await user(), randomUUID()];
    await reserve(an, { listingId, quantity: 1 }, key).expect(201);
    const res = await reserve(an, { listingId, quantity: 2 }, key).expect(409);

    expect(res.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('has no daily limit: 4 bags in a day across listings is fine', async () => {
    const an = await user();
    await reserve(an, { listingId: await listing(), quantity: 3 }).expect(201);
    await reserve(an, { listingId: await listing(), quantity: 1 }).expect(201);
  });

  it('still caps one booking at 3 bags', async () => {
    await reserve(await user(), { listingId: await listing(), quantity: 4 }).expect(400);
  });

  it('10 people racing for the last bag: exactly one gets it', async () => {
    const listingId = await listing({ left: 1 });
    const people = await Promise.all(Array.from({ length: 10 }, () => user()));
    const results = await Promise.all(people.map((p) => reserve(p, { listingId, quantity: 1 })));

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(new Set(results.filter((r) => r.status !== 201).map((r) => `${r.status} ${r.body.code}`))).toEqual(
      new Set(['409 STOCK_UNAVAILABLE']),
    );
    expect(await left(listingId)).toBe(0);
  });

  it('refuses more bags than are left', async () => {
    const listingId = await listing({ left: 2 });
    const res = await reserve(await user(), { listingId, quantity: 3 }).expect(409);

    expect(res.body.code).toBe('STOCK_UNAVAILABLE');
    expect(await left(listingId)).toBe(2);
  });

  it('refuses bags that are paused or past the booking cutoff', async () => {
    const an = await user();
    for (const listingId of [await listing({ status: 'paused' }), await listing({ start: minutes(10) })]) {
      const res = await reserve(an, { listingId, quantity: 1 }).expect(409);
      expect(res.body.code).toBe('BAG_UNAVAILABLE');
    }
  });

  it('rejects a bad request before touching anything', async () => {
    const [listingId, an] = [await listing(), await user()];
    await reserve(an, { listingId, quantity: 1 }, null).expect(400); // no Idempotency-Key
    for (const quantity of [0, 4, 1.5, '1']) await reserve(an, { listingId, quantity }).expect(400);
    await reserve(an, { listingId: 'not-a-uuid', quantity: 1 }).expect(400);
    await reserve(an, { listingId: randomUUID(), quantity: 1 }).expect(404);
    await request(app.getHttpServer()).post('/reservations').send({ listingId, quantity: 1 }).expect(401);

    expect(await left(listingId)).toBe(5);
  });

  describe('my tickets', () => {
    it('lists only my own tickets, latest pickup first', async () => {
      const [an, binh] = [await user(), await user()];
      const later = await reserve(an, { listingId: await listing({ start: minutes(180) }), quantity: 1 }).expect(201);
      const sooner = await reserve(an, { listingId: await listing({ start: minutes(60) }), quantity: 1 }).expect(201);
      await reserve(binh, { listingId: await listing(), quantity: 1 }).expect(201);

      const res = await as(an).get('/me/reservations').expect(200);

      expect(res.body.items.map((r: { id: string }) => r.id)).toEqual([later.body.id, sooner.body.id]);
      expect(res.body.items[0]).toMatchObject({ status: 'reserved', bag: { name: expect.any(String) } });
    });

    it("opens one ticket by id, and never someone else's", async () => {
      const [an, binh] = [await user(), await user()];
      const ticket = await reserve(an, { listingId: await listing(), quantity: 2 }).expect(201);

      const mine = await as(an).get(`/me/reservations/${ticket.body.id}`).expect(200);
      expect(mine.body).toMatchObject({ id: ticket.body.id, code: ticket.body.code, qrToken: ticket.body.qrToken });

      const theirs = await as(binh).get(`/me/reservations/${ticket.body.id}`).expect(404);
      expect(theirs.body.code).toBe('RESERVATION_NOT_FOUND');
      await as(an).get('/me/reservations/not-a-uuid').expect(400);
    });
  });

  describe('cancelling', () => {
    it('before pickup starts: the bags go back on sale and the QR stops working', async () => {
      const [listingId, an] = [await listing(), await user()];
      const ticket = await reserve(an, { listingId, quantity: 2 }).expect(201);

      const res = await as(an).cancel(ticket.body.id).expect(200);

      expect(res.body).toMatchObject({ status: 'cancelled', qrToken: null });
      expect(new Date(res.body.cancelledAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(await left(listingId)).toBe(5);
    });

    it('twice, even at once, gives the bags back only once', async () => {
      const [listingId, an] = [await listing(), await user()];
      const ticket = await reserve(an, { listingId, quantity: 2 }).expect(201);

      const results = await Promise.all([1, 2, 3].map(() => as(an).cancel(ticket.body.id)));

      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(await left(listingId)).toBe(5);
    });

    it('is refused once pickup has started', async () => {
      const [listingId, an] = [await listing(), await user()];
      const ticket = await reserve(an, { listingId, quantity: 1 }).expect(201);
      await db.query(`UPDATE bag_listings SET pickup_start = now() - interval '1 minute' WHERE id = $1`, [listingId]);

      const res = await as(an).cancel(ticket.body.id).expect(409);

      expect(res.body.code).toBe('CANCEL_WINDOW_CLOSED');
      expect(await left(listingId)).toBe(4);
    });

    it("is refused on someone else's ticket", async () => {
      const [listingId, an, binh] = [await listing(), await user(), await user()];
      const ticket = await reserve(an, { listingId, quantity: 1 }).expect(201);

      const res = await as(binh).cancel(ticket.body.id).expect(404);

      expect(res.body.code).toBe('RESERVATION_NOT_FOUND');
      expect(await left(listingId)).toBe(4);
    });

    it('frees the daily limit', async () => {
      const an = await user();
      const ticket = await reserve(an, { listingId: await listing(), quantity: 3 }).expect(201);
      await as(an).cancel(ticket.body.id).expect(200);

      await reserve(an, { listingId: await listing(), quantity: 3 }).expect(201);
    });
  });
});
