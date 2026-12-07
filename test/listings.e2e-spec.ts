// The daily schedule against a real Postgres: owners create, edit, pause and copy listings; staff only read.
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { addDays, vnDate } from '../src/common/vn-time.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

describe('daily schedule (e2e)', () => {
  let app: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const owner = randomUUID();
  const staff = randomUUID();
  let storeId: string;
  let otherStoreId: string;
  const today = vnDate();
  const tomorrow = addDays(today, 1);

  const as = async (user: string) => `Bearer ${await token(user)}`;
  const base = () => `/store/${storeId}/listings`;
  const http = () => request(app.getHttpServer());
  const post = async (path: string, body: object = {}, user = owner) =>
    http()
      .post(path)
      .set('Authorization', await as(user))
      .send(body);

  async function template(
    name: string,
    store = storeId,
    archived = false,
  ): Promise<string> {
    const { rows } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, archived, updated_at) VALUES ($1, $2, 60000, 25000, $3, now()) RETURNING id`,
      [store, name, archived],
    );
    return rows[0].id;
  }

  async function listing(
    templateId: string,
    date: string,
    start: Date,
    qty = 5,
  ): Promise<string> {
    const { rows } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, $3, $3, $4, $4::timestamptz + interval '2 hours', now()) RETURNING id`,
      [templateId, date, qty, start],
    );
    return rows[0].id;
  }

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at)
       SELECT 'e2e-listings-' || n || '-' || $1, 'Quán lịch ' || n, 'bakery', '1 Test', 'ACTIVE', now()
       FROM generate_series(1, 2) n ORDER BY n RETURNING id`,
      [owner],
    );
    [storeId, otherStoreId] = rows.map((r) => r.id);
    await db.query(
      `INSERT INTO store_members (store_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'staff')`,
      [storeId, owner, staff],
    );
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS)
      .useValue(auth.jwks)
      .compile();
    app = setup(ref.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await db.query('DELETE FROM store_members WHERE user_id = ANY($1)', [
      [owner, staff],
    ]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [
      [storeId, otherStoreId],
    ]); // cascades templates and listings
    await db.end();
  });

  it('owners put a bag on a day; staff read the day but cannot change it', async () => {
    const t = await template('Túi lịch 1');
    const res = await post(base(), {
      templateId: t,
      date: tomorrow,
      quantity: 6,
      pickupStart: '18:00',
      pickupEnd: '20:30',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      templateId: t,
      name: 'Túi lịch 1',
      date: tomorrow,
      quantityTotal: 6,
      quantityLeft: 6,
      booked: 0,
      status: 'open',
      bookable: true,
      pickupStart: new Date(`${tomorrow}T18:00:00+07:00`).toISOString(),
    });

    const day = await http()
      .get(`${base()}?date=${tomorrow}`)
      .set('Authorization', await as(staff))
      .expect(200);
    expect(day.body.items.map((l: { id: string }) => l.id)).toEqual([
      res.body.id,
    ]);
    const forbidden = await post(
      base(),
      {
        templateId: t,
        date: tomorrow,
        quantity: 1,
        pickupStart: '18:00',
        pickupEnd: '19:00',
      },
      staff,
    );
    expect([forbidden.status, forbidden.body.code]).toEqual([403, 'FORBIDDEN']);
    await post(`${base()}/${res.body.id}/pause`, {}, staff).then((r) =>
      expect(r.status).toBe(403),
    );

    const dup = await post(base(), {
      templateId: t,
      date: tomorrow,
      quantity: 2,
      pickupStart: '19:00',
      pickupEnd: '20:00',
    });
    expect([dup.status, dup.body.code]).toEqual([409, 'LISTING_EXISTS']);
    const archived = await post(base(), {
      templateId: await template('Túi cũ', storeId, true),
      date: tomorrow,
      quantity: 2,
      pickupStart: '19:00',
      pickupEnd: '20:00',
    });
    expect([archived.status, archived.body.code]).toEqual([
      409,
      'TEMPLATE_ARCHIVED',
    ]);
    const foreign = await post(base(), {
      templateId: await template('Của quán khác', otherStoreId),
      date: tomorrow,
      quantity: 2,
      pickupStart: '19:00',
      pickupEnd: '20:00',
    });
    expect(foreign.status).toBe(404);
    const late = await post(base(), {
      templateId: t,
      date: addDays(today, -1),
      quantity: 2,
      pickupStart: '19:00',
      pickupEnd: '20:00',
    });
    expect([late.status, late.body.code]).toEqual([400, 'BAD_REQUEST']);
  });

  it('quantity never drops below what is booked; the pickup time only moves while nobody has booked', async () => {
    const id = await listing(
      await template('Túi lịch 2'),
      tomorrow,
      new Date(`${tomorrow}T18:00:00+07:00`),
      5,
    );
    const patch = async (body: object) =>
      http()
        .patch(`${base()}/${id}`)
        .set('Authorization', await as(owner))
        .send(body);

    const moved = await patch({ pickupStart: '17:00', pickupEnd: '19:00' });
    expect(moved.status).toBe(200);
    expect(moved.body.pickupEnd).toBe(
      new Date(`${tomorrow}T19:00:00+07:00`).toISOString(),
    );

    await db.query('UPDATE bag_listings SET quantity_left = 2 WHERE id = $1', [
      id,
    ]); // 3 booked
    const below = await patch({ quantity: 2 });
    expect([below.status, below.body.code]).toEqual([
      409,
      'QUANTITY_BELOW_BOOKED',
    ]);
    expect((await patch({ quantity: 3 })).body).toMatchObject({
      quantityTotal: 3,
      quantityLeft: 0,
      booked: 3,
      bookable: false,
    });
    expect((await patch({ quantity: 8 })).body).toMatchObject({
      quantityTotal: 8,
      quantityLeft: 5,
      booked: 3,
    });
    const locked = await patch({ pickupEnd: '21:00' });
    expect([locked.status, locked.body.code]).toEqual([
      409,
      'LISTING_HAS_BOOKINGS',
    ]);
  });

  it('pause and resume a day that is not over; past days are read-only', async () => {
    const t = await template('Túi lịch 3');
    const id = await listing(
      t,
      tomorrow,
      new Date(`${tomorrow}T18:00:00+07:00`),
    );
    const paused = await post(`${base()}/${id}/pause`);
    expect([paused.status, paused.body.status, paused.body.bookable]).toEqual([
      200,
      'paused',
      false,
    ]);
    expect((await post(`${base()}/${id}/resume`)).body).toMatchObject({
      status: 'open',
      bookable: true,
    });

    const past = await listing(
      t,
      addDays(today, -1),
      new Date(Date.now() - 86_400_000),
    );
    const closed = await post(`${base()}/${past}/pause`);
    expect([closed.status, closed.body.code]).toEqual([409, 'LISTING_CLOSED']);
    const otherStore = await listing(
      await template('Khác', otherStoreId),
      tomorrow,
      new Date(`${tomorrow}T18:00:00+07:00`),
    );
    expect((await post(`${base()}/${otherStore}/pause`)).status).toBe(404);
  });

  it('copies a day once: same bags and times, full stock, open; skips archived, already there and too soon', async () => {
    const from = addDays(today, 5);
    const to = addDays(today, 6);
    const [a, b, gone, there] = await Promise.all(
      ['Copy A', 'Copy B', 'Copy lưu trữ', 'Copy có sẵn'].map((n) =>
        template(n),
      ),
    );
    await db.query('UPDATE bag_templates SET archived = true WHERE id = $1', [
      gone,
    ]);
    const aId = await listing(a, from, new Date(`${from}T17:00:00+07:00`), 4);
    await db.query(
      `UPDATE bag_listings SET quantity_left = 1, status = 'paused' WHERE id = $1`,
      [aId],
    );
    await listing(b, from, new Date(`${from}T19:30:00+07:00`), 2);
    await listing(gone, from, new Date(`${from}T18:00:00+07:00`));
    await listing(there, from, new Date(`${from}T18:00:00+07:00`), 9);
    await listing(there, to, new Date(`${to}T18:00:00+07:00`), 1);

    // two taps at once still give one listing per bag
    const [r1, r2] = await Promise.all([
      post(`${base()}/copy`, { from, to }),
      post(`${base()}/copy`, { from, to }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(r1.body.copied + r2.body.copied).toBe(2);
    const items = r2.body.items as {
      name: string;
      quantityTotal: number;
      quantityLeft: number;
      status: string;
      pickupStart: string;
    }[];
    expect(
      items.map((l) => [
        l.name,
        l.quantityTotal,
        l.quantityLeft,
        l.status,
        l.pickupStart,
      ]),
    ).toEqual([
      ['Copy A', 4, 4, 'open', new Date(`${to}T17:00:00+07:00`).toISOString()],
      [
        'Copy có sẵn',
        1,
        1,
        'open',
        new Date(`${to}T18:00:00+07:00`).toISOString(),
      ],
      ['Copy B', 2, 2, 'open', new Date(`${to}T19:30:00+07:00`).toISOString()],
    ]);

    // yesterday to today: a window that would start within 15 minutes is left out
    const soon = await template('Copy sát giờ');
    await listing(
      soon,
      addDays(today, -1),
      new Date(Date.now() - 86_400_000 + 5 * 60_000),
    );
    const res = await post(`${base()}/copy`, {});
    expect(res.body.date).toBe(today);
    expect(res.body.items.map((l: { name: string }) => l.name)).not.toContain(
      'Copy sát giờ',
    );
  });
});
