// PAYMENTS_MODE=sandbox: holds, expiry and the ledger, against a real Postgres.
import { randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { HousekeepingJob } from '../src/housekeeping.js';
import { PrismaService } from '../src/prisma.service.js';
import { newCode } from '../src/reservations.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

describe('payments (e2e)', () => {
  let off: INestApplication;
  let sandbox: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaService();
  const job = new HousekeepingJob(prisma);
  const users: string[] = [];
  const staff = randomUUID();
  let storeId: string;

  async function build(mode: string | undefined, jwks: unknown) {
    const before = process.env.PAYMENTS_MODE;
    if (mode === undefined) delete process.env.PAYMENTS_MODE;
    else process.env.PAYMENTS_MODE = mode;
    // Sandbox needs merchant credentials to start (test values; nothing calls VNPay).
    process.env.VNP_TMN_CODE ??= 'TESTTMN1';
    process.env.VNP_HASH_SECRET ??= 'TESTSECRET';
    try {
      const ref = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(jwks).compile();
      const app = setup(ref.createNestApplication());
      await app.init();
      return app;
    } finally {
      if (before === undefined) delete process.env.PAYMENTS_MODE;
      else process.env.PAYMENTS_MODE = before;
    }
  }

  async function user() {
    const id = randomUUID();
    users.push(id);
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'An', '+84912345678', now())`, [id]);
    return id;
  }

  async function listing(opts: { left?: number; start?: number } = {}) {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [storeId, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, $3, $4, $5, now()) RETURNING id`,
      [t.id, vnDate(), opts.left ?? 5, minutes(opts.start ?? 120), minutes((opts.start ?? 120) + 60)],
    );
    return l.id as string;
  }

  /** A ticket inserted directly; a hold that ended `endedMin` minutes ago (negative: ends later) when pending_payment. */
  async function ticket(listingId: string, status: string, endedMin = 0, quantity = 1, userId?: string) {
    const u = userId ?? (await user());
    const qrToken = randomBytes(32).toString('base64url');
    const code = newCode();
    const { rows: [r] } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, hold_expires_at)
       VALUES ($1, $2, $3, $4, 30000, $5, $6, $7, $8, $9) RETURNING id`,
      [u, listingId, vnDate(), quantity, code, qrToken, randomUUID(), status, status === 'pending_payment' ? minutes(-endedMin) : null],
    );
    return { id: r.id as string, code, userId: u };
  }

  const left = async (id: string) => (await db.query('SELECT quantity_left FROM bag_listings WHERE id = $1', [id])).rows[0].quantity_left as number;
  const status = async (id: string) => (await db.query('SELECT status FROM reservations WHERE id = $1', [id])).rows[0].status as string;
  const bearer = async (id: string) => `Bearer ${await token(id)}`;
  const reserve = async (app: INestApplication, userId: string, body: object, key = randomUUID()) =>
    request(app.getHttpServer()).post('/reservations').set('Authorization', await bearer(userId)).set('Idempotency-Key', key).send(body);

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at) VALUES ('e2e-payments', 'Quán Trả', 'bakery', '1 Test', 'ACTIVE', now())
       ON CONFLICT (slug) DO UPDATE SET status = 'ACTIVE' RETURNING id`,
    );
    storeId = rows[0].id;
    await db.query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1, $2, 'staff')`, [storeId, staff]);
    off = await build(undefined, auth.jwks);
    sandbox = await build('sandbox', auth.jwks);
  });

  afterAll(async () => {
    await off.close();
    await sandbox.close();
    await db.query('DELETE FROM payments WHERE reservation_id IN (SELECT id FROM reservations WHERE user_id = ANY($1))', [users]);
    await db.query('DELETE FROM reservations WHERE user_id = ANY($1)', [users]);
    await db.query('DELETE FROM profiles WHERE id = ANY($1)', [users]);
    await db.query('DELETE FROM store_members WHERE store_id = $1', [storeId]);
    await db.query(`DELETE FROM stores WHERE slug = 'e2e-payments'`);
    await db.end();
    await prisma.$disconnect();
  });

  describe('GET /config', () => {
    it('is public and reports the mode', async () => {
      expect((await request(off.getHttpServer()).get('/config').expect(200)).body).toEqual({ paymentsMode: 'off', holdMinutes: 5 });
      expect((await request(sandbox.getHttpServer()).get('/config').expect(200)).body).toEqual({ paymentsMode: 'sandbox', holdMinutes: 5 });
    });
  });

  describe('booking', () => {
    it('off: reserved with no hold, as before', async () => {
      const l = await listing();
      const res = await reserve(off, await user(), { listingId: l, quantity: 1 }).then((r) => r);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'reserved', holdExpiresAt: null });
      expect(res.body.qrToken).toBeTruthy();
    });

    it('sandbox: pending_payment for 5 minutes, bags taken, no QR token', async () => {
      const l = await listing();
      const before = Date.now();
      const res = await reserve(sandbox, await user(), { listingId: l, quantity: 2 });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending_payment');
      expect(res.body.qrToken).toBeNull();
      const hold = Date.parse(res.body.holdExpiresAt) - before;
      expect(hold).toBeGreaterThan(4.9 * 60_000);
      expect(hold).toBeLessThan(5.1 * 60_000);
      expect(await left(l)).toBe(3);
    });

    it('sandbox: a retry with the same key returns the same hold without taking more bags', async () => {
      const l = await listing();
      const u = await user();
      const key = randomUUID();
      const first = await reserve(sandbox, u, { listingId: l, quantity: 1 }, key);
      const again = await reserve(sandbox, u, { listingId: l, quantity: 1 }, key);
      expect([first.status, again.status]).toEqual([201, 200]);
      expect(again.body.id).toBe(first.body.id);
      expect(await left(l)).toBe(4);
    });

    it('no daily limit: a fourth bag the same day is fine', async () => {
      const u = await user();
      const [a, b] = [await listing(), await listing()];
      await ticket(a, 'pending_payment', -5, 3, u);
      expect((await reserve(sandbox, u, { listingId: b, quantity: 1 })).status).toBe(201);
    });

    it('a paid ticket cannot be cancelled by the buyer (409), and keeps its bags', async () => {
      const l = await listing({ left: 3 });
      const t = await ticket(l, 'reserved', 0, 2);
      await db.query(`INSERT INTO payments (reservation_id, txn_ref, amount_vnd, status, updated_at) VALUES ($1, $2, 60000, 'succeeded', now())`, [t.id, randomUUID().replace(/-/g, '')]);
      const res = await request(sandbox.getHttpServer()).post(`/me/reservations/${t.id}/cancel`).set('Authorization', await bearer(t.userId));
      expect([res.status, res.body.code]).toEqual([409, 'CANCEL_NOT_ALLOWED']);
      expect(await status(t.id)).toBe('reserved');
      expect(await left(l)).toBe(3);
    });

    it('the buyer can cancel a hold and the bags come back once', async () => {
      const l = await listing();
      const u = await user();
      const { body } = await reserve(sandbox, u, { listingId: l, quantity: 2 });
      const cancel = async () =>
        request(sandbox.getHttpServer()).post(`/me/reservations/${body.id}/cancel`).set('Authorization', await bearer(u));
      const [x, y] = await Promise.all([cancel(), cancel()]);
      expect([x.status, y.status]).toEqual([200, 200]);
      expect(x.body.status).toBe('cancelled');
      expect(await left(l)).toBe(5);
    });
  });

  describe('hold expiry', () => {
    it('expires only holds past their end and restocks the bags', async () => {
      const l = await listing({ left: 2 });
      const stale = await ticket(l, 'pending_payment', 1, 2);
      const fresh = await ticket(l, 'pending_payment', -5, 1);
      const paid = await ticket(l, 'reserved', 0, 1);
      await job.expireHolds();
      expect([await status(stale.id), await status(fresh.id), await status(paid.id)]).toEqual(['expired', 'pending_payment', 'reserved']);
      expect(await left(l)).toBe(4);
      await job.expireHolds();
      expect(await left(l)).toBe(4);
    });

    it('restocks exactly once when runs overlap', async () => {
      const l = await listing({ left: 0 });
      for (let i = 0; i < 4; i++) await ticket(l, 'pending_payment', 1, 1);
      const jobs = [job, new HousekeepingJob(prisma), new HousekeepingJob(prisma), new HousekeepingJob(prisma)];
      await Promise.all(jobs.map((j) => j.expireHolds()));
      expect(await left(l)).toBe(4);
      expect(Number((await db.query(`SELECT count(*) n FROM reservations WHERE listing_id = $1 AND status = 'expired'`, [l])).rows[0].n)).toBe(4);
    });

    it('a cancel racing the expiry restocks once', async () => {
      const l = await listing({ left: 0 });
      const t = await ticket(l, 'pending_payment', 1, 2);
      const cancel = async () =>
        request(sandbox.getHttpServer()).post(`/me/reservations/${t.id}/cancel`).set('Authorization', await bearer(t.userId));
      await Promise.all([job.expireHolds(), cancel()]);
      expect(await left(l)).toBe(2);
    });
  });

  describe('store pickups', () => {
    const post = async (path: string, body: object) =>
      request(sandbox.getHttpServer()).post(`/store/${storeId}/pickups/${path}`).set('Authorization', await bearer(staff)).send(body);

    it('verify says unpaid for a hold and cancelled for an expired one', async () => {
      const l = await listing({ start: -10 });
      const hold = await ticket(l, 'pending_payment', -5);
      const gone = await ticket(l, 'expired');
      expect((await post('verify', { code: hold.code })).body.state).toBe('unpaid');
      expect((await post('verify', { code: gone.code })).body.state).toBe('cancelled');
    });

    it('confirm refuses a hold (PAYMENT_PENDING) and an expired ticket (RESERVATION_CANCELLED)', async () => {
      const l = await listing({ start: -10 });
      const hold = await ticket(l, 'pending_payment', -5);
      const gone = await ticket(l, 'expired');
      const a = await post(`${hold.id}/confirm`, { quantity: 1 });
      const b = await post(`${gone.id}/confirm`, { quantity: 1 });
      expect([a.status, a.body.code]).toEqual([409, 'PAYMENT_PENDING']);
      expect([b.status, b.body.code]).toEqual([409, 'RESERVATION_CANCELLED']);
      expect([await status(hold.id), await status(gone.id)]).toEqual(['pending_payment', 'expired']);
    });
  });

  describe('housekeeping leaves holds alone', () => {
    it('does not no-show a hold whose pickup ended', async () => {
      const l = await listing({ start: -200 });
      const hold = await ticket(l, 'pending_payment', -5);
      await job.runBatch();
      expect(await status(hold.id)).toBe('pending_payment');
    });
  });

  describe('database guarantees', () => {
    async function inRollback(fn: (c: pg.PoolClient) => Promise<void>) {
      const c = await db.connect();
      try {
        await c.query('BEGIN');
        await fn(c);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    }
    /** The statement must fail; the savepoint keeps the transaction usable. */
    async function rejected(c: pg.PoolClient, sql: string, params: unknown[] = []) {
      await c.query('SAVEPOINT s');
      await expect(c.query(sql, params)).rejects.toThrow();
      await c.query('ROLLBACK TO s');
    }

    it('refuses UPDATE, DELETE and TRUNCATE on the ledger, and a zero amount', async () => {
      await inRollback(async (c) => {
        const { rows: [e] } = await c.query(
          `INSERT INTO ledger_entries (store_id, kind, amount_vnd) VALUES ($1, 'COMMISSION', 1500) RETURNING id`,
          [storeId],
        );
        await rejected(c, `UPDATE ledger_entries SET note = 'x' WHERE id = $1`, [e.id]);
        await rejected(c, `DELETE FROM ledger_entries WHERE id = $1`, [e.id]);
        await rejected(c, `TRUNCATE ledger_entries`);
        await rejected(c, `INSERT INTO ledger_entries (store_id, kind, amount_vnd) VALUES ($1, 'PAYMENT', 0)`, [storeId]);
        const { rows } = await c.query(`SELECT amount_vnd FROM ledger_entries WHERE id = $1`, [e.id]);
        expect(rows[0].amount_vnd).toBe(1500);
      });
    });

    it('keeps payments.txn_ref unique and amounts positive', async () => {
      const l = await listing();
      const t = await ticket(l, 'pending_payment', -5);
      await inRollback(async (c) => {
        const ins = `INSERT INTO payments (reservation_id, txn_ref, amount_vnd, updated_at) VALUES ($1, $2, $3, now())`;
        await c.query(ins, [t.id, 'ref-1', 30000]);
        await rejected(c, ins, [t.id, 'ref-1', 30000]);
        await rejected(c, ins, [t.id, 'ref-2', 0]);
        await rejected(c, `INSERT INTO payouts (store_id, amount_vnd, reference, created_by) VALUES ($1, 0, 'x', $2)`, [storeId, randomUUID()]);
      });
    });

    it('requires hold_expires_at on a pending_payment ticket', async () => {
      const l = await listing();
      await inRollback(async (c) => {
        await rejected(
          c,
          `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status)
           VALUES ($1, $2, $3, 1, 30000, $4, $5, $5, 'pending_payment')`,
          [randomUUID(), l, vnDate(), newCode(), randomUUID()],
        );
      });
    });
  });
});
