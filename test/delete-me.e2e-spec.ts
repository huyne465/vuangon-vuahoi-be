// DELETE /me against a real Postgres, with a fake Supabase Auth admin client (never the network).
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AUTH_ADMIN, type AuthAdmin } from '../src/auth-admin.js';
import { JWKS } from '../src/auth.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const run = randomUUID().slice(0, 8);
const DAY = '2097-04-10';
const admin = randomUUID();

describe('DELETE /me (e2e)', () => {
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let auth: Awaited<ReturnType<typeof testAuth>>;
  let storeId: string;
  let upcoming: string; // listing whose pickup has not started
  let started: string; // listing whose pickup started
  const apps: INestApplication[] = [];
  const users: string[] = [];
  let n = 0;

  async function start(fake: AuthAdmin | null) {
    const m = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS).useValue(auth.jwks)
      .overrideProvider(AUTH_ADMIN).useValue(fake)
      .compile();
    const a = setup(m.createNestApplication());
    await a.init();
    apps.push(a);
    return a;
  }

  function fakeAdmin(behaviour: () => Promise<void> = async () => {}) {
    const deleted: string[] = [];
    return { deleted, deleteUser: async (id: string) => { deleted.push(id); await behaviour(); } };
  }

  async function newUser() {
    const id = randomUUID();
    users.push(id);
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1,'Gone ${run}','+84912345678',now())`, [id]);
    await db.query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1,$2,'staff')`, [storeId, id]);
    return id;
  }

  async function ticket(userId: string, listing: string, qty: number) {
    const code = `D${run.toUpperCase()}${String(++n).padStart(3, '0')}`;
    const { rows } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, email)
       VALUES ($1,$2,$3,$4,5000,$5,$6,$6,$7) RETURNING id`,
      [userId, listing, DAY, qty, code, randomUUID(), `${userId}@example.com`],
    );
    return { id: rows[0].id as string, code };
  }

  const left = async (listing: string) => (await db.query('SELECT quantity_left FROM bag_listings WHERE id = $1', [listing])).rows[0].quantity_left;
  const row = async (id: string) => (await db.query('SELECT status, email, user_id FROM reservations WHERE id = $1', [id])).rows[0];
  const otp = (ageSec = 10) => [{ method: 'otp', timestamp: Math.floor(Date.now() / 1000) - ageSec }];
  const del = (app: INestApplication, userId: string) =>
    auth.token(userId, { amr: otp() }).then((t) => request(app.getHttpServer()).delete('/me').set('Authorization', `Bearer ${t}`));

  beforeAll(async () => {
    auth = await testAuth();
    const { rows: [s] } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at) VALUES ($1,$2,'bakery','x','DRAFT',now()) RETURNING id`,
      [`del-${run}`, `del ${run}`],
    );
    storeId = s.id;
    const listing = async (start: string, end: string) => {
      const { rows: [t] } = await db.query(
        `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1,$2,80000,5000,now()) RETURNING id`,
        [storeId, `Bag ${++n}`],
      );
      return (await db.query(
        `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
         VALUES ($1,$2,10,5,${start},${end},'open',now()) RETURNING id`,
        [t.id, DAY],
      )).rows[0].id as string;
    };
    upcoming = await listing(`now() + interval '1 day'`, `now() + interval '2 days'`);
    started = await listing(`now() - interval '1 hour'`, `now() + interval '1 hour'`);
    await db.query(`INSERT INTO profiles (id, full_name, phone, is_admin, updated_at) VALUES ($1,'Admin','+84912345678',true,now())`, [admin]);
  });

  afterAll(async () => {
    for (const a of apps) await a.close();
    await db.query('DELETE FROM reservations WHERE user_id = any($1)', [users]);
    await db.query('DELETE FROM stores WHERE id = $1', [storeId]);
    await db.query('DELETE FROM profiles WHERE id = any($1)', [[admin, ...users]]);
    await db.end();
  });

  it('refuses a missing token', async () => {
    const app = await start(fakeAdmin());
    await request(app.getHttpServer()).delete('/me').expect(401);
  });

  it('needs a fresh email OTP: none or older than 5 minutes is 401 REAUTH_REQUIRED, nothing changes', async () => {
    const app = await start(fakeAdmin());
    const id = await newUser();
    const t = await ticket(id, upcoming, 1);
    for (const opts of [{}, { amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) }] }, { amr: otp(301) }]) {
      const res = await request(app.getHttpServer()).delete('/me').set('Authorization', `Bearer ${await auth.token(id, opts)}`);
      expect([res.status, res.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    }
    expect(await row(t.id)).toMatchObject({ status: 'reserved' });
    await del(app, id).then((r) => expect(r.status).toBe(204)); // fresh code: works
  });

  it('cancels upcoming tickets, keeps started ones, scrubs emails, removes profile and memberships', async () => {
    const fake = fakeAdmin();
    const app = await start(fake);
    const id = await newUser();
    const up = await ticket(id, upcoming, 2);
    const st = await ticket(id, started, 1);
    const before = await left(upcoming);

    await del(app, id).then((r) => expect(r.status).toBe(204));

    expect(await row(up.id)).toMatchObject({ status: 'cancelled', email: null, user_id: id });
    expect(await row(st.id)).toMatchObject({ status: 'reserved', email: null, user_id: id });
    expect(await left(upcoming)).toBe(before + 2);
    expect(await left(started)).toBe(5);
    expect((await db.query('SELECT 1 FROM profiles WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await db.query('SELECT 1 FROM store_members WHERE user_id = $1', [id])).rowCount).toBe(0);
    expect(fake.deleted).toEqual([id]);

    // The token is still valid in this test, so /me shows the account without a profile.
    const me = await request(app.getHttpServer()).get('/me').set('Authorization', `Bearer ${await auth.token(id)}`).expect(200);
    expect(me.body).toMatchObject({ profile: null, stores: [], isAdmin: false });

    // Admin list copes with the missing profile.
    const list = await request(app.getHttpServer())
      .get(`/admin/reservations?code=${st.code}`)
      .set('Authorization', `Bearer ${await auth.token(admin, { aal: 'aal2' })}`)
      .expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].buyer).toEqual({ fullName: null, phone: null });
  });

  it('repeating the call changes nothing more and restocks once', async () => {
    const fake = fakeAdmin();
    const app = await start(fake);
    const id = await newUser();
    await ticket(id, upcoming, 1);
    const before = await left(upcoming);
    await del(app, id).then((r) => expect(r.status).toBe(204));
    await del(app, id).then((r) => expect(r.status).toBe(204));
    expect(await left(upcoming)).toBe(before + 1);
    expect(fake.deleted).toEqual([id, id]);
  });

  it('answers 503 when the auth user cannot be deleted and a retry succeeds', async () => {
    let fail = true;
    const fake = fakeAdmin(async () => {
      if (fail) throw new Error('boom');
    });
    const app = await start(fake);
    const id = await newUser();
    const t = await ticket(id, upcoming, 1);
    const res = await del(app, id);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    expect(await row(t.id)).toMatchObject({ status: 'cancelled', email: null }); // the data part committed
    fail = false;
    await del(app, id).then((r) => expect(r.status).toBe(204));
    expect(fake.deleted).toEqual([id, id]);
  });

  it('answers 503 and changes nothing when SUPABASE_SECRET_KEY is not configured', async () => {
    const app = await start(null);
    const id = await newUser();
    const t = await ticket(id, upcoming, 1);
    const res = await del(app, id);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    expect(await row(t.id)).toMatchObject({ status: 'reserved' });
    expect((await row(t.id)).email).not.toBeNull();
    expect((await db.query('SELECT 1 FROM profiles WHERE id = $1', [id])).rowCount).toBe(1);
  });
});
