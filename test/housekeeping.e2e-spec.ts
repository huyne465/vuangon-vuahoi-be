// The no-show and closing sweeps against a real Postgres, plus their effects on cancelling and the daily limit.
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { addDays, vnDate } from '../src/common/vn-time.js';
import { HousekeepingJob } from '../src/housekeeping.js';
import { PrismaService } from '../src/prisma.service.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

describe('housekeeping (e2e)', () => {
  let app: INestApplication;
  let token: (userId: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaService();
  const job = new HousekeepingJob(prisma);
  const users = new Map<string, string>();
  let storeId: string;

  /** A listing; pickup ended `endedMin` minutes ago (negative: ends later). */
  async function listing(endedMin: number, date = vnDate(), status = 'open') {
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, $2, 80000, 30000, now()) RETURNING id`,
      [storeId, `bag ${randomUUID()}`],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, status, updated_at)
       VALUES ($1, $2, 5, 5, now() - ($3::int + 60) * interval '1 minute', now() - $3::int * interval '1 minute', $4, now()) RETURNING id`,
      [t.id, date, endedMin, status],
    );
    return l.id as string;
  }

  async function ticket(listingId: string, status = 'reserved', quantity = 1, userId?: string) {
    const id = userId ?? randomUUID();
    if (!users.has(id)) {
      users.set(id, await token(id));
      await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'An', '+84912345678', now())`, [id]);
    }
    const { rows } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status)
       VALUES ($1, $2, $3, $4, 30000, $5, $6, $6, $7) RETURNING id`,
      [id, listingId, vnDate(), quantity, randomUUID().slice(0, 8).toUpperCase(), randomUUID(), status],
    );
    return { id: rows[0].id as string, userId: id };
  }
  const ticketStatus = async (id: string) => (await db.query('SELECT status FROM reservations WHERE id = $1', [id])).rows[0].status;
  const listingStatus = async (id: string) => (await db.query('SELECT status FROM bag_listings WHERE id = $1', [id])).rows[0].status;
  const left = async (id: string) => (await db.query('SELECT quantity_left FROM bag_listings WHERE id = $1', [id])).rows[0].quantity_left;

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const { rows } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at)
       VALUES ('e2e-housekeeping', 'Quán Dọn', 'bakery', '1 Test', 'ACTIVE', now())
       ON CONFLICT (slug) DO UPDATE SET status = 'ACTIVE' RETURNING id`,
    );
    storeId = rows[0].id;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(JWKS).useValue(auth.jwks).compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await db.query('DELETE FROM reservations WHERE user_id = ANY($1)', [[...users.keys()]]);
    await db.query('DELETE FROM profiles WHERE id = ANY($1)', [[...users.keys()]]);
    await db.query(`DELETE FROM stores WHERE slug = 'e2e-housekeeping'`);
    await db.end();
    await prisma.$disconnect();
  });

  it('marks tickets 30 minutes past pickup end as no_show, leaves the rest, and is idempotent', async () => {
    const [late, soon, cancelledLate] = [await listing(31), await listing(29), await listing(31)];
    const [a, b, c] = [await ticket(late), await ticket(soon), await ticket(cancelledLate, 'cancelled')];

    await job.runBatch();
    expect(await ticketStatus(a.id)).toBe('no_show');
    expect(await ticketStatus(b.id)).toBe('reserved');
    expect(await ticketStatus(c.id)).toBe('cancelled');
    expect(await left(late)).toBe(5); // not restocked

    // Run again: our tickets stay as they are. (Not a global count: other e2e files run in parallel on
    // the same DB and may leave ended tickets of their own for this job.)
    await job.runBatch();
    expect([await ticketStatus(a.id), await ticketStatus(b.id), await ticketStatus(c.id)]).toEqual([
      'no_show', 'reserved', 'cancelled',
    ]);
  });

  it("closes open and paused listings of earlier days, not today's, and is idempotent", async () => {
    const yesterday = addDays(vnDate(), -1);
    const [open, paused, today, closed] = [
      await listing(-60, yesterday, 'open'),
      await listing(-60, yesterday, 'paused'),
      await listing(-60, vnDate(), 'open'),
      await listing(-60, yesterday, 'closed'),
    ];
    await job.runBatch();
    expect([await listingStatus(open), await listingStatus(paused), await listingStatus(today), await listingStatus(closed)]).toEqual([
      'closed', 'closed', 'open', 'closed',
    ]);
    await job.runBatch(); // idempotent for our listings (not a global count: other files share the DB)
    expect([await listingStatus(open), await listingStatus(paused), await listingStatus(today), await listingStatus(closed)]).toEqual([
      'closed', 'closed', 'open', 'closed',
    ]);
  });

  it('a no_show ticket cannot be cancelled and still counts toward the daily limit', async () => {
    const t = await ticket(await listing(31), 'reserved', 3);
    await job.runBatch();
    const auth = { Authorization: `Bearer ${users.get(t.userId)}` };

    const res = await request(app.getHttpServer()).post(`/me/reservations/${t.id}/cancel`).set(auth).expect(409);
    expect(res.body.code).toBe('CANCEL_WINDOW_CLOSED');
    expect(await ticketStatus(t.id)).toBe('no_show');

    const open = await listing(-120);
    const over = await request(app.getHttpServer())
      .post('/reservations').set(auth).set('Idempotency-Key', randomUUID()).send({ listingId: open, quantity: 1 }).expect(409);
    expect(over.body.code).toBe('DAILY_QUOTA_EXCEEDED');
  });
});
