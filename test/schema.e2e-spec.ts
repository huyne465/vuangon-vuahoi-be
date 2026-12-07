// Runs against a migrated + seeded database (CI: `prisma migrate reset --force` first).
// Every write happens inside a transaction that is rolled back.
import pg from 'pg';
import { vnDate } from '../src/common/vn-time.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

async function inRollback<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(sql, params);
  return Number(rows[0].n);
}

describe('seeded catalog', () => {
  it('has at least 5 active stores and 15 bag templates', async () => {
    expect(
      await count(`select count(*) n from stores where status = 'ACTIVE'`),
    ).toBeGreaterThanOrEqual(5);
    expect(await count('select count(*) n from bag_templates')).toBeGreaterThanOrEqual(15);
  });

  it("has open listings for today's Vietnam date", async () => {
    expect(
      await count(
        `select count(*) n from bag_listings where service_date = $1 and status = 'open'`,
        [vnDate()],
      ),
    ).toBeGreaterThanOrEqual(15);
  });
});

describe('bag_listings constraints', () => {
  const insertListing = (c: pg.PoolClient, total: number, left: number, start: string, end: string) =>
    c.query(
      `insert into bag_listings (template_id, service_date, quantity_total, quantity_left, pickup_start, pickup_end, updated_at)
       select id, '2030-01-01', $1, $2, $3, $4, now() from bag_templates limit 1`,
      [total, left, start, end],
    );

  it('rejects negative stock', async () => {
    await expect(
      inRollback((c) => insertListing(c, 5, -1, '2030-01-01T11:00Z', '2030-01-01T13:00Z')),
    ).rejects.toThrow(/check constraint/);
  });

  it('rejects stock above the total', async () => {
    await expect(
      inRollback((c) => insertListing(c, 5, 6, '2030-01-01T11:00Z', '2030-01-01T13:00Z')),
    ).rejects.toThrow(/check constraint/);
  });

  it('rejects a pickup window that ends before it starts', async () => {
    await expect(
      inRollback((c) => insertListing(c, 5, 5, '2030-01-01T13:00Z', '2030-01-01T11:00Z')),
    ).rejects.toThrow(/check constraint/);
  });

  it('accepts a valid listing and generates its id in the database', async () => {
    const { rows } = await inRollback((c) =>
      insertListing(c, 5, 5, '2030-01-01T11:00Z', '2030-01-01T13:00Z').then(() =>
        c.query(`select id from bag_listings where service_date = '2030-01-01'`),
      ),
    );
    expect(rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('bag_templates constraints', () => {
  const insertTemplate = (c: pg.PoolClient, original: number, sale: number) =>
    c.query(
      `insert into bag_templates (store_id, name, original_price, sale_price, updated_at)
       select id, 'constraint test', $1, $2, now() from stores limit 1`,
      [original, sale],
    );

  it('rejects a sale price above the original price', async () => {
    await expect(inRollback((c) => insertTemplate(c, 30000, 40000))).rejects.toThrow(
      /check constraint/,
    );
  });

  it('rejects a zero sale price', async () => {
    await expect(inRollback((c) => insertTemplate(c, 30000, 0))).rejects.toThrow(
      /check constraint/,
    );
  });
});

describe('row level security', () => {
  // Supabase exposes the public schema through its Data API; RLS with no policies
  // keeps anon/authenticated clients out. Only the API (table owner) reads these tables.
  it('is enabled on every table in the public schema', async () => {
    const { rows } = await pool.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`,
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });
});
