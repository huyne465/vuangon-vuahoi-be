// Admin API against a real Postgres: guard (is_admin + MFA), store/member management, reservations table, overview.
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

// A far-future service date keeps overview numbers ours alone, whatever else is in the database.
const DAY = '2099-06-15';
const run = randomUUID().slice(0, 8);

describe('admin (e2e)', () => {
  let app: INestApplication;
  let token: (id: string, opts?: { aal?: 'aal1' | 'aal2' }) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const admin = randomUUID();
  const buyer = randomUUID();
  const staffUser = randomUUID();
  const staffEmail = `Staff-${run}@Example.com`;
  let jwt2: string;

  const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object, jwt = jwt2) => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${jwt}`);
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS)
      .useValue(auth.jwks)
      .compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
    // Supabase owns the auth schema, and CI's Postgres has none: make a stand-in here, in the test database only
    // (never in a migration, which would clash with the real auth.users on Supabase).
    await db.query('CREATE SCHEMA IF NOT EXISTS auth');
    await db.query('CREATE TABLE IF NOT EXISTS auth.users (id uuid primary key, email text)');
    await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [staffUser, staffEmail]);
    for (const id of [admin, buyer])
      await db.query(
        `INSERT INTO profiles (id, full_name, phone, is_admin, updated_at) VALUES ($1, 'Test ${run}', '+84912345678', $2, now())`,
        [id, id === admin],
      );
    jwt2 = await token(admin, { aal: 'aal2' });
  });

  afterAll(async () => {
    await db.query(`DELETE FROM reservations WHERE service_date = $1`, [DAY]);
    await db.query(`DELETE FROM stores WHERE slug LIKE $1`, [`%${run}%`]);
    await db.query('DELETE FROM auth.users WHERE id = $1', [staffUser]);
    await db.query('DELETE FROM profiles WHERE id = any($1)', [[admin, buyer]]);
    await db.end();
    await app.close();
  });

  describe('guard', () => {
    it('asks for a token', async () => {
      expect((await request(app.getHttpServer()).get('/admin/overview')).status).toBe(401);
    });

    it('refuses a buyer, and a user with no profile', async () => {
      for (const id of [buyer, randomUUID()]) {
        const res = await call('get', '/admin/overview', undefined, await token(id, { aal: 'aal2' }));
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
      }
    });

    it('asks an admin without MFA to step up', async () => {
      const res = await call('get', '/admin/overview', undefined, await token(admin));
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('MFA_REQUIRED');
    });

    it('lets an admin with MFA in, and reads is_admin from the database each time', async () => {
      expect((await call('get', '/admin/overview')).status).toBe(200);
      await db.query('UPDATE profiles SET is_admin = false WHERE id = $1', [admin]);
      try {
        const res = await call('get', '/admin/overview');
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
      } finally {
        await db.query('UPDATE profiles SET is_admin = true WHERE id = $1', [admin]);
      }
      expect((await call('get', '/admin/overview')).status).toBe(200);
    });
  });

  describe('stores', () => {
    const slug = `cafe-${run}`;
    let id: string;
    const body = { name: `Cà phê Đồng Khởi ${run}`, slug, category: 'cafe', address: '1 Đồng Khởi, Q1' };

    it('creates a DRAFT store with the default commission', async () => {
      const res = await call('post', '/admin/stores', body);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ slug, status: 'DRAFT', commissionBps: 1000, category: 'cafe' });
      id = res.body.id;
    });

    it('rejects a duplicate slug with 409', async () => {
      const res = await call('post', '/admin/stores', body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('STORE_SLUG_CONFLICT');
    });

    it('rejects bad input with 400', async () => {
      for (const bad of [
        { ...body, slug: 'Bad Slug' },
        { ...body, name: '' },
        { ...body, category: 'pizza' },
        { ...body, commissionBps: 10_001 },
        { ...body, lat: 91 },
      ]) {
        const res = await call('post', '/admin/stores', bad);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('BAD_REQUEST');
      }
    });

    it('reads one, 404 for an unknown id, 400 for a malformed one', async () => {
      expect((await call('get', `/admin/stores/${id}`)).body.slug).toBe(slug);
      expect((await call('get', `/admin/stores/${randomUUID()}`)).status).toBe(404);
      expect((await call('get', '/admin/stores/nope')).status).toBe(400);
    });

    it('searches by name without accents, and by status', async () => {
      const hit = await call('get', `/admin/stores?q=${encodeURIComponent(`dong khoi ${run}`)}`);
      expect(hit.body.items.map((s: { id: string }) => s.id)).toEqual([id]);
      const bySlug = await call('get', `/admin/stores?q=CAFE-${run}`);
      expect(bySlug.body.items).toHaveLength(1);
      const active = await call('get', `/admin/stores?q=${run}&status=ACTIVE`);
      expect(active.body.items).toHaveLength(0);
      expect((await call('get', '/admin/stores?status=nope')).status).toBe(400);
    });

    it('edits fields, status and commission; clears nullable fields', async () => {
      const res = await call('patch', `/admin/stores/${id}`, {
        name: `Renamed ${run}`,
        status: 'ACTIVE',
        commissionBps: 1500,
        district: 'Quận 1',
        lat: 10.77,
        lng: 106.7,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ name: `Renamed ${run}`, status: 'ACTIVE', commissionBps: 1500, district: 'Quận 1', lat: 10.77 });
      const cleared = await call('patch', `/admin/stores/${id}`, { district: null });
      expect(cleared.body.district).toBeNull();
    });

    it('rejects an empty or invalid patch, and a missing store', async () => {
      expect((await call('patch', `/admin/stores/${id}`, {})).status).toBe(400);
      expect((await call('patch', `/admin/stores/${id}`, { status: 'GONE' })).status).toBe(400);
      expect((await call('patch', `/admin/stores/${id}`, { commissionBps: -1 })).status).toBe(400);
      expect((await call('patch', `/admin/stores/${randomUUID()}`, { name: 'x' })).status).toBe(404);
    });

    describe('members', () => {
      it('is empty, then an upsert adds the user (email matched ignoring case)', async () => {
        expect((await call('get', `/admin/stores/${id}/members`)).body.items).toEqual([]);
        const res = await call('put', `/admin/stores/${id}/members`, { email: staffEmail.toLowerCase(), role: 'staff' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ userId: staffUser, role: 'staff' });
        const list = (await call('get', `/admin/stores/${id}/members`)).body.items;
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ userId: staffUser, role: 'staff', email: staffEmail });
      });

      it('changes the role on a second PUT', async () => {
        await call('put', `/admin/stores/${id}/members`, { email: staffEmail, role: 'owner' });
        const list = (await call('get', `/admin/stores/${id}/members`)).body.items;
        expect(list).toHaveLength(1);
        expect(list[0].role).toBe('owner');
      });

      it('answers 404 USER_NOT_FOUND for an unknown email, 400 for bad input, 404 for a missing store', async () => {
        const unknown = await call('put', `/admin/stores/${id}/members`, { email: `nobody-${run}@example.com`, role: 'staff' });
        expect(unknown.status).toBe(404);
        expect(unknown.body.code).toBe('USER_NOT_FOUND');
        expect((await call('put', `/admin/stores/${id}/members`, { email: 'not-an-email', role: 'staff' })).status).toBe(400);
        expect((await call('put', `/admin/stores/${id}/members`, { email: staffEmail, role: 'boss' })).status).toBe(400);
        expect((await call('put', `/admin/stores/${randomUUID()}/members`, { email: staffEmail, role: 'staff' })).status).toBe(404);
        expect((await call('get', `/admin/stores/${randomUUID()}/members`)).status).toBe(404);
      });

      it('removes a member, then 404', async () => {
        expect((await call('delete', `/admin/stores/${id}/members/${staffUser}`)).status).toBe(204);
        expect((await call('get', `/admin/stores/${id}/members`)).body.items).toEqual([]);
        expect((await call('delete', `/admin/stores/${id}/members/${staffUser}`)).status).toBe(404);
        expect((await call('delete', `/admin/stores/${id}/members/nope`)).status).toBe(400);
      });
    });
  });

  describe('reservations and overview', () => {
    let storeA: string;
    let storeB: string;
    let activeBefore: number;
    const codes: string[] = [];

    async function makeStore(name: string, status: string) {
      const { rows } = await db.query(
        `INSERT INTO stores (slug, name, category, address, status, updated_at) VALUES ($1,$2,'bakery','x',$3::"StoreStatus", now()) RETURNING id`,
        [`${name}-${run}`, `${name} ${run}`, status],
      );
      return rows[0].id as string;
    }

    async function listing(store: string, name: string, price: number, left: number, status = 'open') {
      const { rows: [t] } = await db.query(
        `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1,$2,80000,$3,now()) RETURNING id`,
        [store, name, price],
      );
      const { rows: [l] } = await db.query(
        `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
         VALUES ($1,$2,10,$3,$2::date + time '18:00' - interval '7 hours', $2::date + time '19:00' - interval '7 hours', $4::"ListingStatus", now()) RETURNING id`,
        [t.id, DAY, left, status],
      );
      return l.id as string;
    }

    /** Rows 0-1 and 2-3 share a created_at, so the id tiebreak is exercised; row 5 is the newest. */
    async function reservation(listingId: string, qty: number, price: number, status: string, n: number) {
      const code = `T${run.toUpperCase()}${String(n).padStart(2, '0')}`;
      await db.query(
        `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, created_at, cancelled_at, email)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8::"ReservationStatus", timestamptz '2099-06-14 10:00:00.123456+00' + $9 * interval '1 second', $10, 'secret@example.com')`,
        [buyer, listingId, DAY, qty, price, code, randomUUID(), status, [0, 0, 1, 1, 2, 3][n], status === 'cancelled' ? new Date() : null],
      );
      codes.push(code);
      return code;
    }

    beforeAll(async () => {
      activeBefore = Number((await db.query(`SELECT count(*) n FROM stores WHERE status = 'ACTIVE'`)).rows[0].n);
      storeA = await makeStore('res-a', 'ACTIVE');
      storeB = await makeStore('res-b', 'DRAFT');
      const l1 = await listing(storeA, 'bag one', 30000, 3);
      const l2 = await listing(storeA, 'bag two', 50000, 4);
      await listing(storeB, 'bag three', 20000, 9, 'closed');
      // 6 reservations; the first two pairs share a created_at so the id tiebreak is exercised.
      await reservation(l1, 2, 30000, 'reserved', 0);
      await reservation(l1, 1, 30000, 'reserved', 1);
      await reservation(l2, 3, 50000, 'reserved', 2);
      await reservation(l2, 1, 50000, 'cancelled', 3);
      await reservation(l1, 1, 30000, 'cancelled', 4);
      await reservation(l2, 2, 50000, 'reserved', 5);
    });

    it('lists newest first with the agreed fields and never leaks the token or email', async () => {
      const res = await call('get', `/admin/reservations?date=${DAY}`);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(6);
      expect(res.body.nextCursor).toBeNull();
      const times = res.body.items.map((r: { createdAt: string }) => Date.parse(r.createdAt));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(res.body.items[0]).toMatchObject({
        quantity: 2,
        unitPrice: 50000,
        total: 100000,
        status: 'reserved',
        bagName: 'bag two',
        store: { id: storeA, name: `res-a ${run}` },
        buyer: { fullName: `Test ${run}`, phone: '+84912345678' },
      });
      expect(res.body.items[0].pickupStart).toBeTruthy();
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('qrToken');
      expect(text).not.toContain('secret@example.com');
    });

    it('pages with a stable cursor: no row twice, none missed', async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await call('get', `/admin/reservations?date=${DAY}&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
        expect(res.status).toBe(200);
        expect(res.body.items.length).toBeLessThanOrEqual(2);
        seen.push(...res.body.items.map((r: { code: string }) => r.code));
        cursor = res.body.nextCursor;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toHaveLength(6);
      expect(new Set(seen)).toEqual(new Set(codes));
    });

    it('filters by store, status, code (any case) and date', async () => {
      expect((await call('get', `/admin/reservations?date=${DAY}&storeId=${storeA}`)).body.items).toHaveLength(6);
      expect((await call('get', `/admin/reservations?date=${DAY}&storeId=${storeB}`)).body.items).toHaveLength(0);
      expect((await call('get', `/admin/reservations?date=${DAY}&status=cancelled`)).body.items).toHaveLength(2);
      const byCode = await call('get', `/admin/reservations?code=${codes[2].toLowerCase()}`);
      expect(byCode.body.items.map((r: { code: string }) => r.code)).toEqual([codes[2]]);
      expect((await call('get', '/admin/reservations?date=2099-06-16&storeId=' + storeA)).body.items).toHaveLength(0);
    });

    it('validates the query', async () => {
      for (const q of ['date=2099-02-30', 'date=tomorrow', 'storeId=x', 'status=paid', 'limit=0', 'limit=101', 'limit=abc', 'cursor=@@']) {
        const res = await call('get', `/admin/reservations?${q}`);
        expect(res.status, q).toBe(400);
        expect(res.body.code).toBe('BAD_REQUEST');
      }
    });

    it('sums the day: stores, open listings, bags left, reservations and value by status', async () => {
      await db.query(`UPDATE stores SET status = 'ACTIVE' WHERE id = $1`, [storeB]);
      const res = await call('get', `/admin/overview?date=${DAY}`);
      expect(res.status).toBe(200);
      expect(res.body.date).toBe(DAY);
      expect(res.body.activeStores).toBeGreaterThanOrEqual(activeBefore + 1);
      expect(res.body.openListings).toBe(2); // the closed one does not count
      expect(res.body.bagsLeft).toBe(7);
      expect(res.body.reservations.reserved).toEqual({ reservations: 4, bags: 8, value: 2 * 30000 + 30000 + 3 * 50000 + 2 * 50000 });
      expect(res.body.reservations.cancelled).toEqual({ reservations: 2, bags: 2, value: 50000 + 30000 });
      expect(res.body.reservedValue).toBe(340000);
    });

    it('defaults to today and answers zeros for a quiet day; rejects a bad date', async () => {
      const quiet = await call('get', '/admin/overview?date=2099-01-01');
      expect(quiet.body).toMatchObject({ openListings: 0, bagsLeft: 0, reservedValue: 0 });
      expect(quiet.body.reservations.reserved).toEqual({ reservations: 0, bags: 0, value: 0 });
      expect((await call('get', '/admin/overview')).body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect((await call('get', '/admin/overview?date=nope')).status).toBe(400);
    });
  });
});
