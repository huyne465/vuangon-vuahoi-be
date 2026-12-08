// Today's orders for a store, against a real Postgres.
import { randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { addDays, vnDate } from '../src/common/vn-time.js';
import { newCode } from '../src/reservations.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

describe('store reservations (e2e)', () => {
  let app: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let a: string;
  let b: string;
  const buyer = randomUUID();
  const staff = randomUUID();
  const owner = randomUUID();
  const outsider = randomUUID();
  const day = addDays(vnDate(), 40 + Math.floor(Math.random() * 300)); // a private date, so other suites' rows never mix in

  async function ticket(o: { store?: string; date?: string; start?: number; status?: string; qty?: number; picked?: number; pickedAt?: number; created?: number; user?: string }) {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [o.store ?? a, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, 0, $3, $4, now()) RETURNING id`,
      [t.id, o.date ?? day, minutes(o.start ?? 0), minutes((o.start ?? 0) + 60)],
    );
    const { rows: [r] } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, picked_up_quantity, picked_up_at, created_at, hold_expires_at, payment_method)
       VALUES ($1, $2, $3, $4, 30000, $5, $6, $7, $8::"ReservationStatus", $9, $10, $11,
               CASE WHEN $8 = 'pending_payment' THEN now() + interval '5 minutes' END, 'cash') RETURNING id`,
      [o.user ?? buyer, l.id, o.date ?? day, o.qty ?? 1, newCode(), randomBytes(32).toString('base64url'), randomUUID(), o.status ?? 'reserved', o.picked ?? null, o.pickedAt === undefined ? null : minutes(o.pickedAt), minutes(o.created ?? -100)],
    );
    return r.id as string;
  }
  const get = async (path: string, user = staff) =>
    request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${await token(user)}`);

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(auth.jwks).compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
    // Stores of its own: borrowed seeded stores can be changed or deleted by parallel files, and must not collect test bags.
    const { rows } = await db.query<{ id: string }>(
      `insert into stores (slug, name, category, address, status, updated_at)
       select 'e2e-store-orders-' || n || '-' || $1, 'Quán đơn ' || n, 'bakery', '1 Test', 'DRAFT', now()
       from generate_series(1, 2) n order by n returning id`,
      [buyer],
    );
    [a, b] = rows.map((r) => r.id);
    await db.query(`insert into store_members (store_id, user_id, role) values ($1,$2,'staff'),($1,$3,'owner'),($4,$5,'staff')`, [a, staff, owner, b, outsider]);
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'Lan Tran', '+84912345678', now())`, [buyer]);
  });

  afterAll(async () => {
    await db.query('delete from store_members where user_id = any($1)', [[staff, owner, outsider]]);
    await db.query('delete from reservations where user_id = $1', [buyer]);
    await db.query('delete from stores where id = any($1)', [[a, b]]); // cascades templates and listings
    await db.query('delete from profiles where id = $1', [buyer]);
    await db.end();
    await app.close();
  });

  it('lists the day in order with a summary, partial pickups included, and no secrets', async () => {
    const late = await ticket({ start: 30, qty: 2 });
    const early = await ticket({ start: 10, qty: 3 });
    const sameStartNewer = await ticket({ start: 10, qty: 1, created: -10 });
    const pickedOld = await ticket({ status: 'picked_up', qty: 3, picked: 2, pickedAt: -50 });
    const pickedNew = await ticket({ status: 'picked_up', qty: 1, picked: 1, pickedAt: -5 });
    const noShow = await ticket({ status: 'no_show', qty: 2 });
    const cancelled = await ticket({ status: 'cancelled', qty: 1 });
    await ticket({ status: 'pending_payment', qty: 2 }); // unpaid hold: not the store's order yet
    await ticket({ status: 'expired', qty: 1 }); // lapsed hold
    await ticket({ store: b }); // another store
    await ticket({ date: addDays(day, 1) }); // another day

    const res = await get(`/store/${a}/reservations?date=${day}`);
    expect(res.status).toBe(200);
    expect(res.body.date).toBe(day);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([early, sameStartNewer, late, pickedNew, pickedOld, noShow, cancelled]);
    expect(res.body.summary).toEqual({
      toCollect: { tickets: 3, bags: 6, amountVnd: 180000 },
      pickedUp: { tickets: 2, bags: 3, amountVnd: 90000 },
      noShow: { tickets: 1, bags: 2 },
      cancelled: { tickets: 1 },
    });
    const first = res.body.items[0];
    expect(first).toMatchObject({ status: 'reserved', quantity: 3, unitPrice: 30000, totalPrice: 90000, buyer: { fullName: 'Lan Tran', phone: '+84912345678' } });
    expect(first.code).toHaveLength(8);
    expect(Object.keys(first).sort()).toEqual(
      ['bagName', 'buyer', 'cancelReason', 'cancelledAt', 'cancelledBy', 'code', 'createdAt', 'id', 'paymentMethod', 'pickedUpAt', 'pickedUpQuantity', 'pickupEnd', 'pickupStart', 'quantity', 'status', 'totalPrice', 'unitPrice'],
    );
  });

  it('defaults to today and returns an empty day', async () => {
    const res = await get(`/store/${a}/reservations`, owner);
    expect(res.status).toBe(200);
    expect(res.body.date).toBe(vnDate());
    const empty = await get(`/store/${a}/reservations?date=2020-01-01`);
    expect(empty.body.items).toEqual([]);
    expect(empty.body.summary.toCollect).toEqual({ tickets: 0, bags: 0, amountVnd: 0 });
  });

  it('rejects a bad date', async () => {
    for (const d of ['nope', '2026-02-31', '2026-1-1', '']) expect((await get(`/store/${a}/reservations?date=${d}`)).status).toBe(400);
    expect((await get(`/store/${a}/reservations?date=2026-01-01&date=2026-01-02`)).status).toBe(400);
  });

  it('refuses staff of another store and people with no store', async () => {
    expect((await get(`/store/${a}/reservations`, outsider)).status).toBe(403);
    expect((await get(`/store/${a}/reservations`, buyer)).status).toBe(403);
    expect((await request(app.getHttpServer()).get(`/store/${a}/reservations`)).status).toBe(401);
  });
});
