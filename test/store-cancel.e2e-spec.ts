// The store cancels an order: refund, restock rules, email, permissions. Real Postgres, fake mail.
import { randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { PrismaService } from '../src/prisma.service.js';
import { ReservationEmailJob, type Mail, type MailProvider } from '../src/reservation-email.js';
import { newCode } from '../src/reservations.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

describe('store cancels an order (e2e)', () => {
  let app: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaService();
  const sent: Mail[] = [];
  const mail: MailProvider = { send: async (m) => void sent.push(m) };
  const owner = randomUUID();
  const staff = randomUUID();
  const buyer = randomUUID();
  let storeId: string;

  async function ticket(o: { paid?: boolean; status?: string; email?: string } = {}) {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, 'Túi hủy ' || gen_random_uuid(), 80000, 30000, now()) RETURNING id`,
      [storeId],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, 3, now() + interval '1 hour', now() + interval '2 hours', now()) RETURNING id`,
      [t.id, vnDate()],
    );
    const email = o.email ?? `${randomUUID()}@example.com`;
    const { rows: [r] } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, email)
       VALUES ($1, $2, $3, 2, 30000, $4, $5, $6, $7::"ReservationStatus", $8) RETURNING id`,
      [buyer, l.id, vnDate(), newCode(), randomBytes(32).toString('base64url'), randomUUID(), o.status ?? 'reserved', email],
    );
    if (o.paid) await db.query(`INSERT INTO payments (reservation_id, txn_ref, amount_vnd, status, updated_at) VALUES ($1, $2, 60000, 'succeeded', now())`, [r.id, randomUUID().replace(/-/g, '')]);
    return { id: r.id as string, listing: l.id as string, email };
  }
  const cancel = async (id: string, body: object, user = owner) =>
    request(app.getHttpServer()).post(`/store/${storeId}/reservations/${id}/cancel`).set('Authorization', `Bearer ${await token(user)}`).send(body);
  const left = async (l: string) => (await db.query('SELECT quantity_left FROM bag_listings WHERE id = $1', [l])).rows[0].quantity_left as number;
  const pay = async (id: string) => (await db.query('SELECT status FROM payments WHERE reservation_id = $1', [id])).rows[0]?.status as string | undefined;

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    app = setup((await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(auth.jwks).compile()).createNestApplication());
    await app.init();
    const { rows: [s] } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at) VALUES ($1, 'Quán Hủy', 'bakery', '1 Test', 'DRAFT', now()) RETURNING id`,
      [`e2e-store-cancel-${buyer}`],
    );
    storeId = s.id;
    await db.query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'staff')`, [storeId, owner, staff]);
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'Lan', '+84912345678', now())`, [buyer]);
  });

  afterAll(async () => {
    await db.query('DELETE FROM payments WHERE reservation_id IN (SELECT id FROM reservations WHERE user_id = $1)', [buyer]);
    await db.query('DELETE FROM reservations WHERE user_id = $1', [buyer]);
    await db.query('DELETE FROM store_members WHERE store_id = $1', [storeId]);
    await db.query('DELETE FROM stores WHERE id = $1', [storeId]);
    await db.query('DELETE FROM profiles WHERE id = $1', [buyer]);
    await db.end();
    await prisma.$disconnect();
    await app.close();
  });

  it('paid + sold_out: refund_due, bags not restocked, email queued and sent with the refund note', async () => {
    const t = await ticket({ paid: true });
    const res = await cancel(t.id, { reason: 'sold_out', note: 'Hết sạch rồi' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'cancelled', cancelledBy: 'store', cancelReason: 'sold_out' });
    expect(await pay(t.id)).toBe('refund_due');
    expect(await left(t.listing)).toBe(3);
    const q = (await db.query('SELECT status, cancelled_by, cancel_reason, cancel_note, cancel_email_sent_at FROM reservations WHERE id = $1', [t.id])).rows[0];
    expect(q).toMatchObject({ status: 'cancelled', cancelled_by: 'store', cancel_reason: 'sold_out', cancel_note: 'Hết sạch rồi', cancel_email_sent_at: null });

    await new ReservationEmailJob(prisma, mail).runBatch();
    const m = sent.find((x) => x.to === t.email)!;
    expect(m.subject).toContain('hủy đơn');
    expect(m.text).toContain('hết túi');
    expect(m.text).toContain('Hết sạch rồi');
    expect(m.text).toContain('hoàn lại');
    expect((await db.query('SELECT cancel_email_sent_at FROM reservations WHERE id = $1', [t.id])).rows[0].cancel_email_sent_at).not.toBeNull();
  });

  it('closed keeps the bags off sale, other puts them back; repeating is a no-op', async () => {
    const c = await ticket();
    expect((await cancel(c.id, { reason: 'closed' })).status).toBe(200);
    expect(await left(c.listing)).toBe(3);
    const o = await ticket();
    expect((await cancel(o.id, { reason: 'other' })).status).toBe(200);
    expect((await cancel(o.id, { reason: 'other' })).status).toBe(200);
    expect(await left(o.listing)).toBe(5);
    expect(await pay(o.id)).toBeUndefined();
  });

  it('staff get 403, bad reasons 400, picked-up tickets 409, other stores 404', async () => {
    const t = await ticket();
    expect((await cancel(t.id, { reason: 'closed' }, staff)).status).toBe(403);
    expect((await cancel(t.id, { reason: 'bored' })).status).toBe(400);
    expect((await cancel(t.id, {})).status).toBe(400);
    expect((await db.query('SELECT status FROM reservations WHERE id = $1', [t.id])).rows[0].status).toBe('reserved');
    const p = await ticket({ status: 'picked_up' });
    const res = await cancel(p.id, { reason: 'other' });
    expect([res.status, res.body.code]).toEqual([409, 'CANCEL_NOT_ALLOWED']);
    expect((await cancel(randomUUID(), { reason: 'other' })).status).toBe(404);
  });

  it('GET /me reports rescued bags and savings from picked-up tickets only', async () => {
    const t = await ticket();
    await db.query(`UPDATE reservations SET status = 'picked_up', picked_up_quantity = 2, picked_up_at = now() WHERE id = $1`, [t.id]);
    const res = await request(app.getHttpServer()).get('/me').set('Authorization', `Bearer ${await token(buyer)}`);
    expect(res.body.rescued).toEqual({ bags: 2, saved: 100000 }); // (80000 - 30000) x 2
  });
});
