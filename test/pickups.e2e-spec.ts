// Ticket scanning at the store, against a real Postgres.
import { randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { newCode } from '../src/reservations.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

describe('pickups (e2e)', () => {
  let app: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let a: string;
  let b: string;
  const buyer = randomUUID();
  const staff = randomUUID();
  const owner = randomUUID();
  const outsider = randomUUID();

  /** A ticket for store `store`; pickup window `start`..`end` minutes from now. */
  async function ticket(opts: { store?: string; start?: number; end?: number; qty?: number; status?: string } = {}) {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at)
       VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [opts.store ?? a, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, 0, $3, $4, now()) RETURNING id`,
      [t.id, vnDate(), minutes(opts.start ?? -10), minutes(opts.end ?? 50)],
    );
    const qrToken = randomBytes(32).toString('base64url');
    const code = newCode();
    const { rows: [r] } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status)
       VALUES ($1, $2, $3, $4, 30000, $5, $6, $7, $8) RETURNING id`,
      [buyer, l.id, vnDate(), opts.qty ?? 2, code, qrToken, randomUUID(), opts.status ?? 'reserved'],
    );
    return { id: r.id as string, qrToken, code };
  }

  const post = async (user: string, path: string, body: object = {}) =>
    request(app.getHttpServer()).post(path).set('Authorization', `Bearer ${await token(user)}`).send(body);
  const verify = (code: string, store = a, user = staff) => post(user, `/store/${store}/pickups/verify`, { code });
  const confirm = (id: string, quantity: unknown, store = a, user = staff) =>
    post(user, `/store/${store}/pickups/${id}/confirm`, { quantity });

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS)
      .useValue(auth.jwks)
      .compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
    const { rows } = await db.query<{ id: string }>(`select id from stores order by name limit 2`);
    [a, b] = rows.map((r) => r.id);
    await db.query(
      `insert into store_members (store_id, user_id, role) values ($1,$2,'staff'),($1,$3,'owner'),($4,$5,'staff')`,
      [a, staff, owner, b, outsider],
    );
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'Lan Tran', '+84912345678', now())`, [buyer]);
  });

  afterAll(async () => {
    await db.query('delete from store_members where user_id = any($1)', [[staff, owner, outsider]]);
    await db.query('delete from profiles where id = $1', [buyer]);
    await db.end();
    await app.close();
  });

  it('verifies by QR token and by a lowercase spaced backup code, without leaking secrets', async () => {
    const t = await ticket();
    const byQr = await verify(t.qrToken);
    expect(byQr.status).toBe(200);
    expect(byQr.body.state).toBe('eligible');
    expect(byQr.body.reservation).toMatchObject({
      id: t.id,
      code: t.code,
      quantity: 2,
      totalPrice: 60000,
      buyer: { fullName: 'Lan Tran', phone: '+84912345678' },
    });
    expect(JSON.stringify(byQr.body)).not.toContain(t.qrToken);
    expect(JSON.stringify(byQr.body)).not.toContain('@example.com');
    const spaced = `${t.code.slice(0, 4)} ${t.code.slice(4)}`.toLowerCase();
    expect((await verify(spaced)).body.reservation.id).toBe(t.id);
  });

  it('answers 404 for another store ticket and for unknown codes', async () => {
    const other = await ticket({ store: b });
    for (const code of [other.qrToken, other.code, 'ZZZZZZZZ', 'nonsense', randomBytes(32).toString('base64url')]) {
      const res = await verify(code);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('RESERVATION_NOT_FOUND');
    }
    expect((await confirm(other.id, 1)).status).toBe(404);
    expect((await verify('', a)).status).toBe(400);
  });

  it('requires membership of the store', async () => {
    const t = await ticket();
    expect((await verify(t.code, a, outsider)).status).toBe(403);
    expect((await confirm(t.id, 1, a, outsider)).status).toBe(403);
    expect((await verify(t.code, a, buyer)).status).toBe(403);
  });

  it('reports each state', async () => {
    expect((await verify((await ticket({ start: 30, end: 90 })).code)).body.state).toBe('early');
    expect((await verify((await ticket({ start: -120, end: -40 })).code)).body.state).toBe('expired');
    expect((await verify((await ticket({ start: -120, end: -20 })).code)).body.state).toBe('eligible'); // inside the 30 min grace
    expect((await verify((await ticket({ status: 'cancelled' })).code)).body.state).toBe('cancelled');
    const picked = await ticket();
    await confirm(picked.id, 1);
    const v = await verify(picked.code);
    expect(v.body.state).toBe('already_picked');
    expect(v.body.reservation.pickedUpQuantity).toBe(1);
  });

  it('confirms once; the second confirm is 409 ALREADY_PICKED_UP; the buyer can no longer cancel', async () => {
    const t = await ticket({ qty: 3 });
    const ok = await confirm(t.id, 2, a, owner);
    expect(ok.status).toBe(200);
    expect(ok.body.reservation).toMatchObject({ status: 'picked_up', pickedUpQuantity: 2 });
    const { rows } = await db.query('select picked_up_by, picked_up_at from reservations where id = $1', [t.id]);
    expect(rows[0].picked_up_by).toBe(owner);
    expect(rows[0].picked_up_at).not.toBeNull();
    const again = await confirm(t.id, 2);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_PICKED_UP');
    const cancel = await post(buyer, `/me/reservations/${t.id}/cancel`);
    expect(cancel.status).toBe(409);
    const mine = await request(app.getHttpServer())
      .get(`/me/reservations/${t.id}`)
      .set('Authorization', `Bearer ${await token(buyer)}`);
    expect(mine.body).toMatchObject({ status: 'picked_up', pickedUpQuantity: 2, qrToken: null });
  });

  it('lets exactly one of two concurrent confirms win', async () => {
    const t = await ticket();
    const res = await Promise.all([confirm(t.id, 1), confirm(t.id, 1, a, owner)]);
    expect(res.map((r) => r.status).sort((x, y) => x - y)).toEqual([200, 409]);
  });

  it('validates the quantity', async () => {
    const t = await ticket({ qty: 2 });
    for (const q of [0, 4, 3, -1, 1.5, '1', null]) expect((await confirm(t.id, q)).status).toBe(400);
    expect((await confirm(t.id, 1)).status).toBe(200);
  });

  it('refuses after the grace period and for cancelled tickets', async () => {
    const late = await ticket({ start: -120, end: -40 });
    const r = await confirm(late.id, 1);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('PICKUP_WINDOW_CLOSED');
    const cancelled = await ticket({ status: 'cancelled' });
    expect((await confirm(cancelled.id, 1)).body.code).toBe('RESERVATION_CANCELLED');
    const early = await ticket({ start: 30, end: 90 });
    expect((await confirm(early.id, 1)).status).toBe(200); // early is allowed
  });

  it('rate limits verify per person and store (429 RATE_LIMITED)', async () => {
    const statuses: number[] = [];
    let last;
    for (let i = 0; i < 31; i++) {
      last = await verify('ZZZZZZZZ', b, outsider);
      statuses.push(last.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 404)).toBe(true);
    expect(last!.status).toBe(429);
    expect(last!.body.code).toBe('RATE_LIMITED');
    // another store/person is unaffected
    expect((await verify('ZZZZZZZZ', a, staff)).status).toBe(404);
  });
});
