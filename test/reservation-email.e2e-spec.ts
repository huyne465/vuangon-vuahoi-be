// The confirmation-email outbox against a real Postgres, with a fake mail provider (nothing is sent).
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { vnDate } from '../src/common/vn-time.js';
import { PrismaService } from '../src/prisma.service.js';
import { MAIL, ReservationEmailJob, type Mail, type MailProvider } from '../src/reservation-email.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

class FakeMail implements MailProvider {
  sent: Mail[] = [];
  failFor = new Set<string>(); // recipient addresses that fail
  delayMs = 0;
  async send(mail: Mail) {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failFor.has(mail.to)) throw new Error('resend responded 500');
    this.sent.push(mail);
  }
}

describe('reservation confirmation email (e2e)', () => {
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaService();
  const fake = new FakeMail();
  const job = new ReservationEmailJob(prisma, fake);
  const users: string[] = [];
  let storeId: string;
  let listingId: string;
  let endedListingId: string;

  /** A reserved ticket with its own buyer; `email` null means no address was known. */
  async function ticket(email: string | null = `${randomUUID()}@example.com`, status = 'reserved', listing = listingId) {
    const userId = randomUUID();
    users.push(userId);
    await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'Lan', '+84912345678', now())`, [userId]);
    const { rows } = await db.query(
      `INSERT INTO reservations (user_id, listing_id, service_date, quantity, unit_price, code, qr_token, idempotency_key, status, email)
       VALUES ($1, $2, $3, 1, 30000, $4, $5, $5, $6, $7) RETURNING id`,
      [userId, listing, vnDate(), randomUUID().slice(0, 8).toUpperCase(), randomUUID(), status, email],
    );
    return { id: rows[0].id as string, email };
  }
  const row = async (id: string) =>
    (await db.query('SELECT confirmation_email_sent_at AS at, email_attempts AS n FROM reservations WHERE id = $1', [id])).rows[0];
  const sentTo = (email: string | null) => fake.sent.filter((m) => m.to === email);

  beforeAll(async () => {
    const { rows: [s] } = await db.query(
      `INSERT INTO stores (slug, name, category, address, status, updated_at)
       VALUES ('e2e-email', 'Quán Thư', 'bakery', '1 Test', 'ACTIVE', now())
       ON CONFLICT (slug) DO UPDATE SET status = 'ACTIVE' RETURNING id`,
    );
    storeId = s.id;
    const { rows: [t] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, 'Túi thử', 80000, 30000, now()) RETURNING id`,
      [storeId],
    );
    const { rows: [l] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 50, 50, now() + interval '2 hours', now() + interval '3 hours', now()) RETURNING id`,
      [t.id, vnDate()],
    );
    listingId = l.id;
    const { rows: [t2] } = await db.query(
      `INSERT INTO bag_templates (store_id, name, original_price, sale_price, updated_at) VALUES ($1, 'Túi hôm qua', 80000, 30000, now()) RETURNING id`,
      [storeId],
    );
    const { rows: [ended] } = await db.query(
      `INSERT INTO bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       VALUES ($1, $2, 50, 50, now() - interval '3 hours', now() - interval '1 hour', now()) RETURNING id`,
      [t2.id, vnDate()],
    );
    endedListingId = ended.id;
  });

  beforeEach(async () => {
    fake.sent = [];
    fake.failFor.clear();
    fake.delayMs = 0;
    // Tickets other e2e files left waiting must not take part in these runs.
    await db.query(`UPDATE reservations SET email_attempts = 5 WHERE confirmation_email_sent_at IS NULL AND email_attempts < 5`);
  });

  afterAll(async () => {
    await db.query('DELETE FROM reservations WHERE user_id = ANY($1)', [users]);
    await db.query('DELETE FROM profiles WHERE id = ANY($1)', [users]);
    await db.query(`DELETE FROM stores WHERE slug = 'e2e-email'`); // cascades the template and listing
    await db.end();
    await prisma.$disconnect();
  });

  it('sends one email per booked ticket and records it', async () => {
    const t = await ticket();
    await job.runBatch();
    await job.runBatch();

    const mails = sentTo(t.email);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.idempotencyKey).toBe(`reservation-confirmation/${t.id}`);
    expect(mails[0]!.subject).toContain('Túi thử');
    expect((await row(t.id)).at).not.toBeNull();
  });

  it('retries a failed send on the next run, without a duplicate', async () => {
    const t = await ticket();
    fake.failFor.add(t.email!);
    expect(await job.runBatch()).toEqual({ sent: 0, failed: 1 }); // one try per run, not a loop
    expect(await row(t.id)).toMatchObject({ at: null, n: 1 });

    fake.failFor.clear();
    await job.runBatch();
    await job.runBatch();
    expect(sentTo(t.email)).toHaveLength(1);
    expect(await row(t.id)).toMatchObject({ n: 1 });
    expect((await row(t.id)).at).not.toBeNull();
  });

  it('gives up after 5 failures', async () => {
    const t = await ticket();
    fake.failFor.add(t.email!);
    for (let i = 0; i < 7; i++) await job.runBatch();
    expect(await row(t.id)).toMatchObject({ at: null, n: 5 });
    fake.failFor.clear();
    await job.runBatch();
    expect(sentTo(t.email)).toHaveLength(0);
  });

  it('skips a ticket cancelled before the run and one with no address', async () => {
    const cancelled = await ticket(undefined, 'cancelled');
    const anon = await ticket(null);
    await job.runBatch();
    expect(sentTo(cancelled.email)).toHaveLength(0);
    expect((await row(anon.id)).n).toBe(0);
    expect(fake.sent.filter((m) => m.idempotencyKey.endsWith(anon.id))).toHaveLength(0);
  });

  it('never sends a confirmation once the pickup window is over (e.g. mail was switched on later)', async () => {
    const late = await ticket(undefined, 'reserved', endedListingId);
    await job.runBatch();
    expect(sentTo(late.email)).toHaveLength(0);
    expect(await row(late.id)).toMatchObject({ at: null, n: 0 });
  });

  it('two runs at once send each ticket once', async () => {
    const tickets = await Promise.all([1, 2, 3, 4, 5, 6].map(() => ticket()));
    fake.delayMs = 50;
    await Promise.all([job.runBatch(), job.runBatch()]);

    // Other e2e files book at the same time, so look at everything sent: no ticket twice.
    expect(new Set(fake.sent.map((m) => m.idempotencyKey)).size).toBe(fake.sent.length);
    for (const t of tickets) expect(sentTo(t.email)).toHaveLength(1);
  });

  describe('booking', () => {
    let app: INestApplication;
    let userId: string;
    let tokenFor: string;

    beforeAll(async () => {
      const auth = await testAuth();
      userId = randomUUID();
      users.push(userId);
      tokenFor = await auth.token(userId);
      await db.query(`INSERT INTO profiles (id, full_name, phone, updated_at) VALUES ($1, 'An', '+84912345678', now())`, [userId]);
      const throwing: MailProvider = { send: () => Promise.reject(new Error('Resend is down')) };
      const m = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(JWKS).useValue(auth.jwks)
        .overrideProvider(MAIL).useValue(throwing)
        .compile();
      app = setup(m.createNestApplication());
      await app.init();
    });
    afterAll(() => app.close());

    it('still succeeds when mail is down, and leaves the email for the job', async () => {
      const res = await request(app.getHttpServer())
        .post('/reservations')
        .set('Authorization', `Bearer ${tokenFor}`)
        .set('Idempotency-Key', randomUUID())
        .send({ listingId, quantity: 1 })
        .expect(201);

      const r = await row(res.body.id);
      expect(r).toMatchObject({ at: null, n: 0 });
      const { rows } = await db.query('SELECT email FROM reservations WHERE id = $1', [res.body.id]);
      expect(rows[0].email).toBe(`${userId}@example.com`);

      await job.runBatch();
      expect(sentTo(`${userId}@example.com`)).toHaveLength(1);
      expect(JSON.stringify(res.body)).not.toContain('@example.com');
    });
  });
});
