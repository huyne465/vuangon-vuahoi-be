// Reconciliation and settlements against a real Postgres: numbers, rounding, one settlement per ticket, races.
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

// Dates of our own (far future), so no other test's tickets fall in our ranges.
const IN = '2098-03-10';
const IN2 = '2098-03-20';
const OUT = '2098-05-01';
const FROM = '2098-03-01';
const TO = '2098-03-31';
const run = randomUUID().slice(0, 8);

describe('settlements (e2e)', () => {
  let app: INestApplication;
  let jwt: string;
  let buyerJwt: string;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const admin = randomUUID();
  const buyer = randomUUID();
  const stores: string[] = [];
  let n = 0;

  const call = (method: 'get' | 'post', path: string, body?: object, token = jwt) => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`);
    return body ? r.send(body) : r;
  };

  async function makeStore(name: string, bps: number) {
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, commission_bps, updated_at)
       VALUES ($1,$2,'bakery','x','ACTIVE',$3, now()) RETURNING id`,
      [`${name}-${run}`, `${name} ${run}`, bps],
    );
    stores.push(rows[0].id);
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1,'Bag',80000,5000,now()) RETURNING id`,
      [rows[0].id],
    );
    return { id: rows[0].id as string, template: t.id as string, listings: new Map<string, string>() };
  }

  type Store = Awaited<ReturnType<typeof makeStore>>;

  async function ticket(s: Store, date: string, status: string, qty: number, price: number, picked: number | null = null, method = 'cash') {
    let listing = s.listings.get(date);
    if (!listing) {
      const { rows: [l] } = await db.query(
        `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
         VALUES ($1,$2,10,5,$2::date + time '18:00' - interval '7 hours', $2::date + time '19:00' - interval '7 hours','open',now()) RETURNING id`,
        [s.template, date],
      );
      listing = l.id as string;
      s.listings.set(date, listing);
    }
    const code = `S${run.toUpperCase()}${String(++n).padStart(3, '0')}`;
    await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, picked_up_at, picked_up_quantity, payment_method)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8::"ReservationStatus", $9, $10, $11)`,
      [buyer, listing, date, qty, price, code, randomUUID(), status, picked ? new Date() : null, picked, method],
    );
    return code;
  }

  const settle = (id: string, body: object = { from: FROM, to: TO }) => call('post', `/admin/stores/${id}/settlements`, body);
  const recon = async (storeId: string, from = FROM, to = TO) =>
    (await call('get', `/admin/reconciliation?from=${from}&to=${to}&storeId=${storeId}`)).body.items as any[];

  beforeAll(async () => {
    const auth = await testAuth();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(auth.jwks).compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
    for (const id of [admin, buyer])
      await db.query(`INSERT INTO profiles (id, full_name, phone, is_admin, updated_at) VALUES ($1,'Test ${run}','+84912345678',$2,now())`, [id, id === admin]);
    jwt = await auth.token(admin, { aal: 'aal2' });
    buyerJwt = await auth.token(buyer, { aal: 'aal2' });
  });

  afterAll(async () => {
    await db.query(`DELETE FROM reservations WHERE user_id = $1`, [buyer]);
    await db.query(`DELETE FROM store_settlements WHERE store_id = any($1)`, [stores]);
    await db.query(`DELETE FROM stores WHERE id = any($1)`, [stores]);
    await db.query('DELETE FROM profiles WHERE id = any($1)', [[admin, buyer]]);
    await db.end();
    await app.close();
  });

  it('is admin only', async () => {
    expect((await call('get', '/admin/reconciliation', undefined, buyerJwt)).status).toBe(403);
    expect((await call('post', `/admin/stores/${randomUUID()}/settlements`, { from: FROM, to: TO }, buyerJwt)).status).toBe(403);
  });

  it('rejects bad ranges and bodies', async () => {
    for (const q of ['from=2098-03-10&to=2098-03-01', 'from=2098-01-01&to=2098-12-31', 'from=nope', 'to=2098-02-30', 'storeId=x'])
      expect((await call('get', `/admin/reconciliation?${q}`)).status).toBe(400);
    const s = await makeStore('bad', 1000);
    for (const body of [{}, { from: TO, to: FROM }, { from: FROM }, { from: FROM, to: TO, note: 5 }])
      expect((await settle(s.id, body)).status).toBe(400);
    expect((await settle(randomUUID())).status).toBe(404);
  });

  it('reconciles picked-up, no-show and cancelled tickets', async () => {
    const s = await makeStore('recon', 1000);
    await ticket(s, IN, 'picked_up', 3, 5005, 2); // partial pickup: 2 x 5005
    await ticket(s, IN, 'picked_up', 1, 5005, 1);
    await ticket(s, IN2, 'no_show', 2, 5005);
    await ticket(s, IN2, 'cancelled', 1, 5005);
    await ticket(s, IN2, 'reserved', 1, 5005);
    await ticket(s, OUT, 'picked_up', 1, 5005, 1);
    const [row, ...rest] = await recon(s.id);
    expect(rest).toEqual([]);
    expect(row).toEqual({
      store: { id: s.id, name: `recon ${run}`, commissionBps: 1000 },
      pickedUp: { tickets: 2, bags: 3, collectedVnd: 15015 },
      unsettled: { tickets: 2, bags: 3, collectedVnd: 15015, commissionVnd: 1502 }, // 1501.5 rounds up
      noShows: { tickets: 1, bags: 2 },
    });
    expect(await recon(s.id, '2098-06-01', '2098-06-30')).toEqual([]);
  });

  it('counts only cash tickets: online-paid pickups are neither reconciled nor settled', async () => {
    const s = await makeStore('cashonly', 1000);
    await ticket(s, IN, 'picked_up', 1, 5000, 1); // cash
    await ticket(s, IN, 'picked_up', 2, 5000, 2, 'online');
    await ticket(s, IN2, 'no_show', 1, 5000, null, 'online');
    const [row] = await recon(s.id);
    expect(row).toMatchObject({ pickedUp: { tickets: 1, bags: 1, collectedVnd: 5000 }, unsettled: { collectedVnd: 5000, commissionVnd: 500 }, noShows: { tickets: 0 } });
    const res = await settle(s.id);
    expect([res.status, res.body.collectedVnd, res.body.tickets]).toEqual([201, 5000, 1]);
  });

  it('settles only unsettled picked-up tickets in range, once', async () => {
    const s = await makeStore('settle', 1000);
    const a = await ticket(s, IN, 'picked_up', 2, 7500, 2); // 15000
    await ticket(s, IN, 'no_show', 1, 7500);
    await ticket(s, IN2, 'cancelled', 1, 7500);
    const outside = await ticket(s, OUT, 'picked_up', 1, 7500, 1);
    const res = await settle(s.id, { from: FROM, to: TO, note: ' March ' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      storeId: s.id, periodFrom: FROM, periodTo: TO, tickets: 1, bags: 2, collectedVnd: 15000,
      commissionBps: 1000, commissionVnd: 1500, note: 'March', createdBy: admin,
    });
    const detail = (await call('get', `/admin/settlements/${res.body.id}`)).body;
    expect(detail.items).toEqual([{ code: a, serviceDate: IN, bagName: 'Bag', pickedUpQuantity: 2, collectedVnd: 15000 }]);
    const { rows } = await db.query(`SELECT code, settlement_id FROM reservations WHERE listing_id = any($1)`, [[...s.listings.values()]]);
    expect(rows.filter((r) => r.settlement_id).map((r) => r.code)).toEqual([a]);
    expect(rows.find((r) => r.code === outside).settlement_id).toBeNull();

    const again = await settle(s.id);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('NOTHING_TO_SETTLE');
    expect((await recon(s.id))[0].unsettled).toEqual({ tickets: 0, bags: 0, collectedVnd: 0, commissionVnd: 0 });
    expect((await recon(s.id))[0].pickedUp.collectedVnd).toBe(15000);
    // the out-of-range ticket is still settleable
    const later = await settle(s.id, { from: OUT, to: OUT });
    expect(later.status).toBe(201);
    expect(later.body.collectedVnd).toBe(7500);
    const list = (await call('get', `/admin/stores/${s.id}/settlements`)).body.items;
    expect(list.map((x: any) => x.id)).toEqual([later.body.id, res.body.id]);
  });

  it('rounds the commission once on the total, using the store rate at settlement time', async () => {
    const s = await makeStore('round', 1000);
    for (let i = 0; i < 3; i++) await ticket(s, IN, 'picked_up', 1, 5005, 1);
    // 15015 x 10% = 1501.5 -> 1502; rounding each ticket (500.5 -> 501) would give 1503
    const res = await settle(s.id);
    expect(res.body).toMatchObject({ collectedVnd: 15015, commissionBps: 1000, commissionVnd: 1502 });
    await db.query(`UPDATE stores SET commission_bps = 2000 WHERE id = $1`, [s.id]);
    expect((await call('get', `/admin/settlements/${res.body.id}`)).body.commissionBps).toBe(1000);
  });

  it('lets only one of two concurrent settles win, leaving no empty settlement', async () => {
    const s = await makeStore('race', 1000);
    for (let i = 0; i < 5; i++) await ticket(s, IN, 'picked_up', 1, 9000, 1);
    const results = await Promise.all([settle(s.id), settle(s.id), settle(s.id)]);
    expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([201, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'NOTHING_TO_SETTLE')).toBe(true);
    const { rows } = await db.query(`SELECT tickets, collected_vnd FROM store_settlements WHERE store_id = $1`, [s.id]);
    expect(rows).toEqual([{ tickets: 5, collected_vnd: 45000 }]);
  });

  it('leaves no settlement when there is nothing to settle', async () => {
    const s = await makeStore('empty', 1000);
    await ticket(s, IN, 'no_show', 1, 5000);
    expect((await settle(s.id)).status).toBe(409);
    const { rows } = await db.query(`SELECT 1 FROM store_settlements WHERE store_id = $1`, [s.id]);
    expect(rows).toEqual([]);
  });
});
