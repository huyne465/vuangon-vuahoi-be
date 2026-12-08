// T18 against a real Postgres: sales booked on pickup / no-show, refunds through a fake VNPay gateway, store revenue,
// payouts. The ledger is append-only, so this suite's store and rows stay (a private slug; nothing else reads them).
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { addDays, vnDate } from '../src/common/vn-time.js';
import { HousekeepingJob } from '../src/housekeeping.js';
import { newCode } from '../src/reservations.js';
import { PAYMENT_GATEWAY, RefundJob, type PaymentGateway, type RefundAttempt, type RefundResult } from '../src/refunds.js';
import { setup } from '../src/setup.js';
import { vnpQuery, vnpSign } from '../src/vnpay.js';
import { testAuth } from './auth-token.js';

const SECRET = 'TESTSECRET';
const minutes = (n: number) => new Date(Date.now() + n * 60_000);

class FakeGateway implements PaymentGateway {
  calls: RefundAttempt[] = [];
  result: RefundResult = { ok: true, code: '00' };
  delayMs = 0;
  async refund(a: RefundAttempt) {
    this.calls.push(a);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return this.result;
  }
}

describe('money (e2e)', () => {
  let app: INestApplication;
  let token: (userId: string, o?: { aal?: 'aal1' | 'aal2' }) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const gateway = new FakeGateway();
  let storeId: string;
  const owner = randomUUID();
  const staff = randomUUID();
  const admin = randomUUID();

  const http = () => request(app.getHttpServer());
  const bearer = async (u: string, aal: 'aal1' | 'aal2' = 'aal1') => `Bearer ${await token(u, { aal })}`;

  async function user() {
    const id = randomUUID();
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'An', '+84912345678', now())`, [id]);
    return id;
  }

  async function listing(startMin = 120) {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [storeId, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, 5, $3, $4, now()) RETURNING id`,
      [t.id, vnDate(), minutes(startMin), minutes(startMin + 60)],
    );
    return l.id as string;
  }

  function ipn(txnRef: string, amount: number) {
    const fields: Record<string, string> = {
      vnp_Amount: String(amount * 100), vnp_ResponseCode: '00', vnp_TmnCode: 'TESTTMN1', vnp_TransactionNo: '15000000',
      vnp_TransactionStatus: '00', vnp_TxnRef: txnRef,
    };
    return http().get('/payments/vnpay/ipn').query({ ...fields, vnp_SecureHash: vnpSign(vnpQuery(fields), SECRET) });
  }

  /** Books 2 bags (60.000đ) while on sale and pays online, then moves the pickup to start `startMin` from now. */
  async function paidTicket(startMin = 120) {
    const buyer = await user();
    const listingId = await listing();
    const booked = await http().post('/reservations').set('Authorization', await bearer(buyer)).set('Idempotency-Key', randomUUID())
      .send({ listingId, quantity: 2 }).expect(201);
    const checkout = await http().post(`/payments/${booked.body.id}/checkout`).set('Authorization', await bearer(buyer)).expect(201);
    expect((await ipn(checkout.body.txnRef, 60000)).body.RspCode).toBe('00');
    await db.query('UPDATE bag_listings SET pickup_start = $2, pickup_end = $3 WHERE id = $1', [listingId, minutes(startMin), minutes(startMin + 60)]);
    return { id: booked.body.id as string, code: booked.body.code as string, buyer, txnRef: checkout.body.txnRef as string };
  }

  const ledger = async (reservationId: string) =>
    (await db.query(`SELECT kind, amount_vnd FROM ledger_entries WHERE reservation_id = $1 ORDER BY kind::text`, [reservationId])).rows;
  const payment = async (txnRef: string) =>
    (await db.query('SELECT status, refund_attempts, refund_error FROM payments WHERE txn_ref = $1', [txnRef])).rows[0];
  const status = async (id: string) => (await db.query('SELECT status FROM reservations WHERE id = $1', [id])).rows[0].status;
  const confirm = async (ticketCode: string, quantity: number) => {
    const v = await http().post(`/store/${storeId}/pickups/verify`).set('Authorization', await bearer(staff)).send({ code: ticketCode }).expect(200);
    return http().post(`/store/${storeId}/pickups/${v.body.reservation.id}/confirm`).set('Authorization', await bearer(staff)).send({ quantity });
  };

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, commission_bps, updated_at)
       VALUES ($1, 'Quán Tiền', 'bakery', '1 Test', 'ACTIVE', 1000, now()) RETURNING id`,
      [`e2e-money-${randomUUID()}`],
    );
    storeId = rows[0].id;
    await db.query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'staff')`, [storeId, owner, staff]);
    await db.query(`INSERT INTO profiles (id, full_name, phone, is_admin, updated_at) VALUES ($1, 'Admin', '+84900000000', true, now())`, [admin]);
    const saved = { ...process.env };
    Object.assign(process.env, { PAYMENTS_MODE: 'sandbox', VNP_TMN_CODE: 'TESTTMN1', VNP_HASH_SECRET: SECRET });
    try {
      const ref = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(JWKS).useValue(auth.jwks)
        .overrideProvider(PAYMENT_GATEWAY).useValue(gateway)
        .compile();
      app = setup(ref.createNestApplication());
      await app.init();
    } finally {
      for (const k of ['PAYMENTS_MODE', 'VNP_TMN_CODE', 'VNP_HASH_SECRET']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  beforeEach(async () => {
    gateway.calls = [];
    gateway.result = { ok: true, code: '00' };
    gateway.delayMs = 0;
    // Payments other suites left waiting for a refund must not take part here.
    await db.query(`UPDATE payments SET refund_attempts = 5 WHERE status = 'refund_due' AND refund_attempts < 5`);
  });

  afterAll(async () => {
    await app.close();
    await db.query('DELETE FROM store_members WHERE store_id = $1', [storeId]);
    await db.end();
  });

  it('a picked-up paid ticket books commission, withholding and the store share; a pay-at-store ticket books nothing', async () => {
    const t = await paidTicket(-10); // pickup started 10 minutes ago
    expect((await confirm(t.code, 2)).status).toBe(200);

    expect(await ledger(t.id)).toEqual([
      { kind: 'COMMISSION', amount_vnd: 6000 },
      { kind: 'PAYMENT', amount_vnd: 60000 },
      { kind: 'SELLER_PAYABLE', amount_vnd: 53100 },
      { kind: 'WITHHOLDING', amount_vnd: 900 },
    ]);

    // Paid at the store (no online payment): nothing in the ledger.
    const buyer = await user();
    const { rows: [r] } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key)
       VALUES ($1, $2, $3, 1, 30000, $4, $5, $6) RETURNING id, code`,
      [buyer, await listing(-10), vnDate(), newCode(), randomUUID(), randomUUID()], // a valid backup code
    );
    expect((await confirm(r.code, 1)).status).toBe(200);
    expect(await ledger(r.id)).toEqual([]);
  });

  it('a paid no-show is not refunded: the sale is booked when the ticket turns no_show, once', async () => {
    const t = await paidTicket(-120); // the pickup window ended long ago
    const job = app.get(HousekeepingJob);
    await job.runBatch();
    await job.runBatch();

    expect(await status(t.id)).toBe('no_show');
    expect((await ledger(t.id)).map((e) => e.kind)).toEqual(['COMMISSION', 'PAYMENT', 'SELLER_PAYABLE', 'WITHHOLDING']);
  });

  it('the store cancelling a paid ticket refunds it in full through VNPay, once', async () => {
    const t = await paidTicket();
    await http().post(`/store/${storeId}/reservations/${t.id}/cancel`).set('Authorization', await bearer(owner)).send({ reason: 'sold_out' }).expect(200);
    expect((await payment(t.txnRef)).status).toBe('refund_due');

    const job = app.get(RefundJob);
    await job.runBatch();
    await job.runBatch();

    // Only this payment's calls: other suites running in parallel may leave refunds of their own for the job.
    const mine = gateway.calls.filter((c) => c.txnRef === t.txnRef);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ amountVnd: 60000, transactionNo: '15000000' });
    expect((await payment(t.txnRef)).status).toBe('refunded');
    expect(await status(t.id)).toBe('cancelled');
    expect(await ledger(t.id)).toEqual([{ kind: 'PAYMENT', amount_vnd: 60000 }, { kind: 'REFUND', amount_vnd: -60000 }]);
  });

  it('money that arrived too late is refunded and the ticket reads refunded', async () => {
    const buyer = await user();
    const booked = await http().post('/reservations').set('Authorization', await bearer(buyer)).set('Idempotency-Key', randomUUID())
      .send({ listingId: await listing(), quantity: 1 }).expect(201);
    const checkout = await http().post(`/payments/${booked.body.id}/checkout`).set('Authorization', await bearer(buyer)).expect(201);
    await db.query(`UPDATE reservations SET status = 'expired', hold_expires_at = NULL WHERE id = $1`, [booked.body.id]);
    await ipn(checkout.body.txnRef, 30000);

    await app.get(RefundJob).runBatch();
    expect(await status(booked.body.id)).toBe('refunded');
  });

  it('a refused refund is retried up to 5 times, then an admin records the manual refund', async () => {
    const t = await paidTicket();
    await http().post(`/store/${storeId}/reservations/${t.id}/cancel`).set('Authorization', await bearer(owner)).send({ reason: 'sold_out' }).expect(200);
    gateway.result = { ok: false, code: '91' };
    const job = app.get(RefundJob);
    for (let i = 0; i < 7; i++) await job.runBatch();

    expect(gateway.calls.filter((c) => c.txnRef === t.txnRef)).toHaveLength(5);
    expect(await payment(t.txnRef)).toEqual({ status: 'refund_due', refund_attempts: 5, refund_error: '91' });

    const listed = await http().get('/admin/refunds?status=refund_due').set('Authorization', await bearer(admin, 'aal2')).expect(200);
    const row = listed.body.items.find((p: { txnRef: string }) => p.txnRef === t.txnRef);
    expect(row).toMatchObject({ refundAttempts: 5, refundError: '91', reservation: { code: t.code } });

    await http().post(`/admin/payments/${row.id}/mark-refunded`).set('Authorization', await bearer(admin, 'aal2')).send({ reference: 'CK 123' }).expect(201);
    expect((await payment(t.txnRef)).status).toBe('refunded');
    expect((await ledger(t.id)).map((e) => e.kind)).toEqual(['PAYMENT', 'REFUND']);
    const again = await http().post(`/admin/payments/${row.id}/mark-refunded`).set('Authorization', await bearer(admin, 'aal2')).send({ reference: 'x' });
    expect([again.status, again.body.code]).toEqual([409, 'PAYMENT_NOT_REFUND_DUE']);
  });

  it('two refund jobs at once refund each payment once', async () => {
    const tickets = await Promise.all([1, 2, 3].map(() => paidTicket()));
    for (const t of tickets) await http().post(`/store/${storeId}/reservations/${t.id}/cancel`).set('Authorization', await bearer(owner)).send({ reason: 'sold_out' }).expect(200);
    gateway.delayMs = 50;
    const job = app.get(RefundJob);
    await Promise.all([job.runBatch(), job.runBatch()]);

    const refunded = tickets.map((t) => gateway.calls.filter((c) => c.txnRef === t.txnRef).length);
    expect(refunded).toEqual([1, 1, 1]);
  });

  it('revenue for owners; payouts only from what is at least 7 days old, never more than available', async () => {
    const t = await paidTicket(-10);
    await confirm(t.code, 2);
    const fresh = await http().get(`/admin/stores/${storeId}/balance`).set('Authorization', await bearer(admin, 'aal2')).expect(200);
    expect(fresh.body.availableVnd).toBe(0); // too recent to pay out

    await db.query('UPDATE reservations SET service_date = $1 WHERE id = $2', [addDays(vnDate(), -8), t.id]);
    const before = (await http().get(`/admin/stores/${storeId}/balance`).set('Authorization', await bearer(admin, 'aal2'))).body;
    expect(before.availableVnd).toBeGreaterThanOrEqual(53100);

    const tooMuch = await http().post(`/admin/stores/${storeId}/payouts`).set('Authorization', await bearer(admin, 'aal2'))
      .send({ amountVnd: before.availableVnd + 1, reference: 'CK x' });
    expect([tooMuch.status, tooMuch.body.code]).toEqual([409, 'PAYOUT_EXCEEDS_BALANCE']);

    // Two admins paying out everything at once: one wins.
    const both = await Promise.all([1, 2].map(async () =>
      http().post(`/admin/stores/${storeId}/payouts`).set('Authorization', await bearer(admin, 'aal2'))
        .send({ amountVnd: before.availableVnd, reference: 'CK all' })));
    expect(both.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
    const after = (await http().get(`/admin/stores/${storeId}/balance`).set('Authorization', await bearer(admin, 'aal2'))).body;
    expect(after).toMatchObject({ availableVnd: 0, paidOutVnd: before.paidOutVnd + before.availableVnd });

    const revenue = await http().get(`/store/${storeId}/revenue`).set('Authorization', await bearer(owner)).expect(200);
    expect(revenue.body.online).toEqual(after);
    expect(revenue.body.commissionBps).toBe(1000);
    expect(revenue.body.sales.tickets).toBeGreaterThanOrEqual(1);
    await http().get(`/store/${storeId}/revenue`).set('Authorization', await bearer(staff)).expect(403);
    await http().get(`/admin/stores/${storeId}/balance`).set('Authorization', await bearer(admin)).expect(403); // aal1
  });
});
