// VNPay checkout and IPN in sandbox mode, against a real Postgres. IPNs are signed here with the test secret,
// exactly as VNPay signs them; nothing calls VNPay.
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { setup } from '../src/setup.js';
import { vnpQuery, vnpSign, vnpVerify } from '../src/vnpay.js';
import { testAuth } from './auth-token.js';

const SECRET = 'TESTSECRET';
const TMN = 'TESTTMN1';
const minutes = (n: number) => new Date(Date.now() + n * 60_000);

describe('VNPay (e2e)', () => {
  let app: INestApplication;
  let token: (userId: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const users: string[] = [];
  let storeId: string;

  async function user() {
    const id = randomUUID();
    users.push(id);
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'An', '+84912345678', now())`, [id]);
    return id;
  }

  async function listing() {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [storeId, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, 5, $3, $4, now()) RETURNING id`,
      [t.id, vnDate(), minutes(120), minutes(180)],
    );
    return l.id as string;
  }

  const as = async (userId: string) => `Bearer ${await token(userId)}`;

  /** Books 2 bags (a sandbox hold) and opens a checkout; returns the ticket and the payment reference. */
  async function heldAndCheckedOut() {
    const buyer = await user();
    const booked = await request(app.getHttpServer())
      .post('/reservations')
      .set('Authorization', await as(buyer))
      .set('Idempotency-Key', randomUUID())
      .send({ listingId: await listing(), quantity: 2 })
      .expect(201);
    expect(booked.body.status).toBe('pending_payment');
    const checkout = await request(app.getHttpServer())
      .post(`/payments/${booked.body.id}/checkout`)
      .set('Authorization', await as(buyer))
      .expect(201);
    return { buyer, ticketId: booked.body.id as string, txnRef: checkout.body.txnRef as string, url: checkout.body.url as string };
  }

  /** An IPN as VNPay sends it: the result fields, signed with the merchant secret. */
  function ipn(txnRef: string, o: { amount?: number; code?: string; status?: string; secret?: string } = {}) {
    const fields: Record<string, string> = {
      vnp_Amount: String(o.amount ?? 60000 * 100),
      vnp_BankCode: 'NCB',
      vnp_CardType: 'ATM',
      vnp_OrderInfo: 'Thanh toan ve TEST',
      vnp_PayDate: '20261207170000',
      vnp_ResponseCode: o.code ?? '00',
      vnp_TmnCode: TMN,
      vnp_TransactionNo: '14000000',
      vnp_TransactionStatus: o.status ?? o.code ?? '00',
      vnp_TxnRef: txnRef,
    };
    const query = { ...fields, vnp_SecureHashType: 'HmacSHA512', vnp_SecureHash: vnpSign(vnpQuery(fields), o.secret ?? SECRET) };
    return request(app.getHttpServer()).get('/payments/vnpay/ipn').query(query);
  }

  const ticketRow = async (id: string) =>
    (await db.query('SELECT status, hold_expires_at FROM reservations WHERE id = $1', [id])).rows[0] as { status: string; hold_expires_at: Date | null };
  const paymentRow = async (txnRef: string) => (await db.query('SELECT status, provider_txn_no FROM payments WHERE txn_ref = $1', [txnRef])).rows[0];
  const ledger = async (ticketId: string) =>
    (await db.query(`SELECT kind, amount_vnd FROM ledger_entries WHERE reservation_id = $1`, [ticketId])).rows as { kind: string; amount_vnd: number }[];

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at) VALUES ($1, 'Quán VNPay', 'bakery', '1 Test', 'ACTIVE', now()) RETURNING id`,
      [`e2e-vnpay-${randomUUID()}`],
    );
    storeId = rows[0].id;
    const saved = { ...process.env };
    Object.assign(process.env, { PAYMENTS_MODE: 'sandbox', VNP_TMN_CODE: TMN, VNP_HASH_SECRET: SECRET, API_PUBLIC_URL: 'https://api.test' });
    try {
      const ref = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(auth.jwks).compile();
      app = setup(ref.createNestApplication());
      await app.init();
    } finally {
      for (const k of ['PAYMENTS_MODE', 'VNP_TMN_CODE', 'VNP_HASH_SECRET', 'API_PUBLIC_URL']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  // The ledger is append-only and its rows block deleting the store, so this suite's store and rows stay
  // (a private slug; nothing else reads them).
  afterAll(async () => {
    await app.close();
    await db.query('DELETE FROM profiles WHERE id = ANY($1)', [users]);
    await db.end();
  });

  it('checkout returns a signed VNPay URL for the held amount, expiring with the hold', async () => {
    const { ticketId, url } = await heldAndCheckedOut();
    const params = Object.fromEntries(new URL(url).searchParams);

    expect(url.startsWith('https://sandbox.vnpayment.vn/paymentv2/vpcpay.html?')).toBe(true);
    expect(params).toMatchObject({
      vnp_Version: '2.1.0',
      vnp_Command: 'pay',
      vnp_TmnCode: TMN,
      vnp_Amount: '6000000', // 2 × 30.000đ × 100
      vnp_CurrCode: 'VND',
      vnp_Locale: 'vn',
      vnp_ReturnUrl: 'https://api.test/payments/vnpay/return',
    });
    expect(params.vnp_OrderInfo).toMatch(/^Thanh toan ve [2-9A-HJ-NP-Z]{8}$/);
    expect(params.vnp_ExpireDate).toMatch(/^\d{14}$/);
    expect(vnpVerify(params, SECRET)).toBe(true);
    expect((await ticketRow(ticketId)).status).toBe('pending_payment');
  });

  it("refuses checkout for someone else's ticket, an unknown one, and a ticket not waiting for payment", async () => {
    const { ticketId } = await heldAndCheckedOut();
    const stranger = await user();
    const res = await request(app.getHttpServer()).post(`/payments/${ticketId}/checkout`).set('Authorization', await as(stranger)).expect(404);
    expect(res.body.code).toBe('RESERVATION_NOT_FOUND');
    await request(app.getHttpServer()).post(`/payments/${randomUUID()}/checkout`).set('Authorization', await as(stranger)).expect(404);
    await request(app.getHttpServer()).post('/payments/not-a-uuid/checkout').set('Authorization', await as(stranger)).expect(400);
    await request(app.getHttpServer()).post(`/payments/${ticketId}/checkout`).expect(401);

    await db.query(`UPDATE reservations SET hold_expires_at = now() - interval '1 second' WHERE id = $1`, [ticketId]);
    const owner = (await db.query('SELECT user_id FROM reservations WHERE id = $1', [ticketId])).rows[0].user_id;
    const late = await request(app.getHttpServer()).post(`/payments/${ticketId}/checkout`).set('Authorization', await as(owner)).expect(409);
    expect(late.body.code).toBe('PAYMENT_NOT_ALLOWED');
  });

  it('a successful IPN turns the hold into a ticket and records the money once; a replay answers 02', async () => {
    const { ticketId, txnRef } = await heldAndCheckedOut();

    expect((await ipn(txnRef).expect(200)).body).toEqual({ RspCode: '00', Message: 'Confirm Success' });
    expect(await ticketRow(ticketId)).toEqual({ status: 'reserved', hold_expires_at: null });
    expect(await paymentRow(txnRef)).toEqual({ status: 'succeeded', provider_txn_no: '14000000' });
    expect(await ledger(ticketId)).toEqual([{ kind: 'PAYMENT', amount_vnd: 60000 }]);

    expect((await ipn(txnRef).expect(200)).body.RspCode).toBe('02');
    expect(await ledger(ticketId)).toHaveLength(1);
  });

  it('identical IPNs arriving together are processed exactly once', async () => {
    const { ticketId, txnRef } = await heldAndCheckedOut();
    const answers = await Promise.all([1, 2, 3, 4].map(() => ipn(txnRef)));

    expect(answers.map((a) => a.body.RspCode as string).sort((x, y) => x.localeCompare(y))).toEqual(['00', '02', '02', '02']);
    expect(await ledger(ticketId)).toHaveLength(1);
    expect((await ticketRow(ticketId)).status).toBe('reserved');
  });

  it('refuses a bad signature (97), an unknown reference (01) and a wrong amount (04) without changing anything', async () => {
    const { ticketId, txnRef } = await heldAndCheckedOut();

    expect((await ipn(txnRef, { secret: 'WRONG' })).body.RspCode).toBe('97');
    expect((await ipn('nosuchref')).body.RspCode).toBe('01');
    expect((await ipn(txnRef, { amount: 100 })).body.RspCode).toBe('04');
    const tampered = await request(app.getHttpServer()).get('/payments/vnpay/ipn').query({ vnp_TxnRef: txnRef, vnp_Amount: '6000000', vnp_ResponseCode: '00' });
    expect(tampered.body.RspCode).toBe('97');

    expect((await ticketRow(ticketId)).status).toBe('pending_payment');
    expect((await paymentRow(txnRef)).status).toBe('pending');
    expect(await ledger(ticketId)).toEqual([]);
  });

  it('a failed payment keeps the hold so the buyer can try again with a new checkout', async () => {
    const { buyer, ticketId, txnRef } = await heldAndCheckedOut();

    expect((await ipn(txnRef, { code: '24' })).body.RspCode).toBe('00'); // 24: the buyer cancelled at VNPay
    expect((await paymentRow(txnRef)).status).toBe('failed');
    expect((await ticketRow(ticketId)).status).toBe('pending_payment');
    expect(await ledger(ticketId)).toEqual([]);

    const again = await request(app.getHttpServer()).post(`/payments/${ticketId}/checkout`).set('Authorization', await as(buyer)).expect(201);
    expect(again.body.txnRef).not.toBe(txnRef);
    expect((await ipn(again.body.txnRef)).body.RspCode).toBe('00');
    expect((await ticketRow(ticketId)).status).toBe('reserved');
  });

  it('money that arrives after the hold expired is recorded and marked for refund', async () => {
    const { ticketId, txnRef } = await heldAndCheckedOut();
    await db.query(`UPDATE reservations SET status = 'expired', hold_expires_at = NULL WHERE id = $1`, [ticketId]);

    expect((await ipn(txnRef)).body.RspCode).toBe('00');
    expect((await ticketRow(ticketId)).status).toBe('refund_due');
    expect((await paymentRow(txnRef)).status).toBe('refund_due');
    expect(await ledger(ticketId)).toEqual([{ kind: 'PAYMENT', amount_vnd: 60000 }]);
  });

  it('a second payment for an already paid ticket keeps the ticket and marks that payment for refund', async () => {
    const { buyer, ticketId, txnRef } = await heldAndCheckedOut();
    const second = await request(app.getHttpServer()).post(`/payments/${ticketId}/checkout`).set('Authorization', await as(buyer)).expect(201);

    expect((await ipn(txnRef)).body.RspCode).toBe('00');
    expect((await ipn(second.body.txnRef)).body.RspCode).toBe('00');

    expect((await ticketRow(ticketId)).status).toBe('reserved');
    expect((await paymentRow(txnRef)).status).toBe('succeeded');
    expect((await paymentRow(second.body.txnRef)).status).toBe('refund_due');
    expect(await ledger(ticketId)).toHaveLength(2);
  });

  it('the return page only shows a message and never changes the ticket', async () => {
    const { ticketId, txnRef } = await heldAndCheckedOut();
    const fields = { vnp_TxnRef: txnRef, vnp_Amount: '6000000', vnp_ResponseCode: '00', vnp_TransactionStatus: '00' };
    const page = await request(app.getHttpServer())
      .get('/payments/vnpay/return')
      .query({ ...fields, vnp_SecureHash: vnpSign(vnpQuery(fields), SECRET) })
      .expect(200);

    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.text).toContain('Đang xác nhận thanh toán');
    expect((await ticketRow(ticketId)).status).toBe('pending_payment');
    expect((await request(app.getHttpServer()).get('/payments/vnpay/return').query({ vnp_ResponseCode: '00' })).text).toContain(
      'Thanh toán chưa hoàn tất',
    );
  });
});
