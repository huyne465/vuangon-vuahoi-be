// Faulty-bag reports against a real Postgres; photos go to a fake private bucket.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { ISSUE_STORAGE, type IssueStorage } from '../src/issues.js';
import { newCode } from '../src/reservations.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

class FakeStorage implements IssueStorage {
  puts = new Map<string, Buffer>();
  async put(key: string, body: Buffer) {
    this.puts.set(key, body);
  }
  async signedUrl(key: string) {
    return `https://fake.test/sign/${key}?token=t`;
  }
}

describe('reservation issues (e2e)', () => {
  let app: INestApplication;
  let token: (id: string, opts?: { aal?: 'aal1' | 'aal2' }) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const storage = new FakeStorage();
  const buyer = randomUUID();
  const other = randomUUID();
  const admin = randomUUID();
  let storeId: string;
  let listingId: string;

  const payable = async () =>
    (await db.query(`SELECT coalesce(sum(amount_vnd), 0)::int AS n FROM ledger_entries WHERE store_id = $1 AND kind = 'SELLER_PAYABLE'`, [storeId])).rows[0].n as number;
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
  const bearer = async (u: string, aal: 'aal1' | 'aal2' = 'aal1') => `Bearer ${await token(u, { aal })}`;

  async function ticket(opts: { status?: string; pickedUpAt?: Date | null; paid?: boolean } = {}) {
    const status = opts.status ?? 'picked_up';
    const { rows: [r] } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, picked_up_at, picked_up_quantity, email)
       VALUES ($1, $2, $3, 1, 30000, $4, $5, $6, $7, $8, $9, 'buyer@example.com') RETURNING id`,
      [buyer, listingId, vnDate(), newCode(), randomBytes(32).toString('base64url'), randomUUID(), status, status === 'picked_up' ? (opts.pickedUpAt ?? hoursAgo(1)) : null, status === 'picked_up' ? 1 : null],
    );
    if (opts.paid)
      await db.query(
        `INSERT INTO payments (reservation_id, txn_ref, amount_vnd, status, updated_at) VALUES ($1, $2, 30000, 'succeeded', now())`,
        [r.id, randomUUID().replaceAll('-', '')],
      );
    return r.id as string;
  }

  const report = async (id: string, user = buyer, description: string | null = 'Túi thiếu món', photo: Buffer | null = fixture('bag.jpg')) => {
    const req = request(app.getHttpServer()).post(`/me/reservations/${id}/issue`).set('Authorization', await bearer(user));
    if (description !== null) req.field('description', description);
    if (photo) req.attach('photo', photo, { filename: 'p.jpg', contentType: 'image/jpeg' });
    return req;
  };
  const adminCall = async (method: 'get' | 'post', path: string, body?: object, aal: 'aal1' | 'aal2' = 'aal2') => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', await bearer(admin, aal));
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS).useValue(auth.jwks)
      .overrideProvider(ISSUE_STORAGE).useValue(storage)
      .compile();
    app = setup(ref.createNestApplication());
    await app.init();
    for (const id of [buyer, other, admin])
      await db.query(`INSERT INTO profiles (id, full_name, phone, is_admin, updated_at) VALUES ($1, 'Issue test', '+84912345678', $2, now())`, [id, id === admin]);
    const { rows: [s] } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at) VALUES ($1, 'Quán lỗi', 'bakery', '1 Test', 'DRAFT', now()) RETURNING id`,
      [`e2e-issues-${buyer}`],
    );
    storeId = s.id;
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, 'Túi lỗi', 80000, 30000, now()) RETURNING id`,
      [storeId],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 5, 0, now() - interval '3 hours', now() - interval '2 hours', now()) RETURNING id`,
      [t.id, vnDate()],
    );
    listingId = l.id;
  });

  afterAll(async () => {
    await app.close();
    // The ledger is append-only: once it holds this store's lines (reversal test), the rows stay under a private slug.
    const { rows } = await db.query('SELECT count(*)::int AS n FROM ledger_entries WHERE store_id = $1', [storeId]);
    if (!rows[0].n) {
      await db.query('DELETE FROM reservation_issues WHERE user_id = $1', [buyer]);
      await db.query('DELETE FROM payments WHERE reservation_id IN (SELECT id FROM reservations WHERE listing_id = $1)', [listingId]);
      await db.query('DELETE FROM reservations WHERE listing_id = $1', [listingId]);
      await db.query('DELETE FROM stores WHERE id = $1', [storeId]); // cascades templates and listings
      await db.query('DELETE FROM profiles WHERE id = ANY($1)', [[buyer, other, admin]]);
    }
    await db.end();
  });

  it('accepts a report within 2 hours: WebP in the private bucket, shown on the ticket', async () => {
    const id = await ticket();
    const res = await report(id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending', description: 'Túi thiếu món' });
    const key = [...storage.puts.keys()].find((k) => k.startsWith(`${id}/`))!;
    expect(key).toMatch(/\.webp$/);
    expect((await sharp(storage.puts.get(key)!).metadata()).format).toBe('webp');

    const one = await request(app.getHttpServer()).get(`/me/reservations/${id}`).set('Authorization', await bearer(buyer));
    expect(one.body.issue).toEqual({ status: 'pending', note: null });
    const list = await request(app.getHttpServer()).get('/me/reservations').set('Authorization', await bearer(buyer));
    expect(list.body.items.find((t: { id: string }) => t.id === id).issue).toEqual({ status: 'pending', note: null });
  });

  it('accepts a PNG too', async () => {
    const res = await report(await ticket(), buyer, 'x', fixture('bag.png'));
    expect(res.status).toBe(201);
  });

  it('refuses after 2 hours with ISSUE_WINDOW_CLOSED (422)', async () => {
    const res = await report(await ticket({ pickedUpAt: hoursAgo(2.1) }));
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('ISSUE_WINDOW_CLOSED');
  });

  it('refuses a ticket that was not picked up with NOT_PICKED_UP', async () => {
    const res = await report(await ticket({ status: 'reserved' }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOT_PICKED_UP');
  });

  it('refuses a second report with ISSUE_EXISTS (409)', async () => {
    const id = await ticket();
    expect((await report(id)).status).toBe(201);
    const again = await report(id);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ISSUE_EXISTS');
  });

  it("does not find another buyer's ticket (404)", async () => {
    const res = await report(await ticket(), other);
    expect(res.status).toBe(404);
  });

  it('validates the description and the photo (BAD_REQUEST / BAD_PHOTO)', async () => {
    const id = await ticket();
    expect((await report(id, buyer, null)).body.code).toBe('BAD_REQUEST');
    expect((await report(id, buyer, 'x'.repeat(1001))).body.code).toBe('BAD_REQUEST');
    expect((await report(id, buyer, 'ok', null)).body.code).toBe('BAD_PHOTO');
    expect((await report(id, buyer, 'ok', Buffer.from('not an image'))).body.code).toBe('BAD_PHOTO');
    expect((await report(id, buyer, 'ok', Buffer.alloc(5 * 1024 * 1024 + 1))).status).toBe(413);
  });

  it('admin lists reports with a signed photo URL; guard applies', async () => {
    const id = await ticket({ paid: true });
    await report(id);
    const list = await adminCall('get', '/admin/issues?status=pending');
    expect(list.status).toBe(200);
    const item = list.body.items.find((i: { reservation: { id: string } }) => i.reservation.id === id);
    expect(item).toMatchObject({
      status: 'pending',
      photoUrl: expect.stringMatching(/^https:\/\/fake\.test\/sign\//),
      user: { email: 'buyer@example.com' },
      store: { name: 'Quán lỗi' },
      reservation: { totalPrice: 30000, paidVnd: 30000 },
    });
    expect((await adminCall('get', '/admin/issues', undefined, 'aal1')).body.code).toBe('MFA_REQUIRED');
    expect((await request(app.getHttpServer()).get('/admin/issues').set('Authorization', await bearer(buyer, 'aal2'))).status).toBe(403);
    expect((await adminCall('get', '/admin/issues?status=bogus')).status).toBe(400);
  });

  it('approve on a paid ticket makes its payment refund_due, once', async () => {
    const id = await ticket({ paid: true });
    const { body: issue } = await report(id);
    const res = await adminCall('post', `/admin/issues/${issue.id}/approve`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('approved');
    const { rows } = await db.query('SELECT status FROM payments WHERE reservation_id = $1', [id]);
    expect(rows).toEqual([{ status: 'refund_due' }]);
    expect((await adminCall('post', `/admin/issues/${issue.id}/approve`)).body.code).toBe('ISSUE_RESOLVED');
  });

  it('approve reverses what the pickup booked: the store payable for the ticket nets to 0', async () => {
    const id = await ticket({ paid: true });
    const { rows: [p] } = await db.query('SELECT id FROM payments WHERE reservation_id = $1', [id]);
    // What bookSale wrote at pickup for a 30000 payment (10% commission, 1.5% withholding).
    for (const [kind, amount] of [['COMMISSION', 3000], ['WITHHOLDING', 450], ['SELLER_PAYABLE', 26550]] as const)
      await db.query('INSERT INTO ledger_entries (store_id, reservation_id, payment_id, kind, amount_vnd) VALUES ($1, $2, $3, $4::"LedgerKind", $5)', [storeId, id, p.id, kind, amount]);
    const before = await payable();
    const { body: issue } = await report(id);
    expect((await adminCall('post', `/admin/issues/${issue.id}/approve`)).status).toBe(200);
    const { rows } = await db.query('SELECT kind::text AS kind, sum(amount_vnd)::int AS net FROM ledger_entries WHERE reservation_id = $1 GROUP BY kind ORDER BY kind', [id]);
    expect(rows).toEqual([{ kind: 'COMMISSION', net: 0 }, { kind: 'SELLER_PAYABLE', net: 0 }, { kind: 'WITHHOLDING', net: 0 }]);
    expect((await db.query('SELECT status FROM payments WHERE id = $1', [p.id])).rows[0].status).toBe('refund_due');
    expect(await payable()).toBe(before - 26550);
  });

  it('approve on an unpaid ticket only records it, with no ledger lines', async () => {
    const id = await ticket();
    const { body: issue } = await report(id);
    expect((await adminCall('post', `/admin/issues/${issue.id}/approve`)).status).toBe(200);
    expect((await db.query('SELECT count(*)::int AS n FROM ledger_entries WHERE reservation_id = $1', [id])).rows[0].n).toBe(0);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1', [id]);
    expect(rows[0].n).toBe(0);
  });

  it('reject needs a note, leaves the payment alone and shows the note to the buyer', async () => {
    const id = await ticket({ paid: true });
    const { body: issue } = await report(id);
    const none = await adminCall('post', `/admin/issues/${issue.id}/reject`, {});
    expect(none.status).toBe(400);
    expect(none.body.code).toBe('BAD_REQUEST');
    const res = await adminCall('post', `/admin/issues/${issue.id}/reject`, { note: 'Ảnh không rõ' });
    expect(res.body).toMatchObject({ status: 'rejected', adminNote: 'Ảnh không rõ' });
    expect((await db.query('SELECT status FROM payments WHERE reservation_id = $1', [id])).rows[0].status).toBe('succeeded');
    const one = await request(app.getHttpServer()).get(`/me/reservations/${id}`).set('Authorization', await bearer(buyer));
    expect(one.body.issue).toEqual({ status: 'rejected', note: 'Ảnh không rõ' });
  });

  it('unknown report id is 404', async () => {
    expect((await adminCall('post', `/admin/issues/${randomUUID()}/approve`)).status).toBe(404);
  });
});
