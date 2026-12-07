// Store access: members only, cross-store refused, staff refused where the owner is required.
import { randomUUID } from 'node:crypto';
import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AuthGuard, JWKS } from '../src/auth.js';
import { PrismaService } from '../src/prisma.service.js';
import { OwnerOnly, StoreAccessGuard } from '../src/store-access.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

// Test-only route, not part of the app: proves @OwnerOnly() end to end.
@Controller('store/:storeId/owner-check')
@UseGuards(AuthGuard, StoreAccessGuard)
class OwnerCheckController {
  @Get()
  @OwnerOnly()
  check() {
    return { ok: true };
  }
}

describe('store access (e2e)', () => {
  let app: INestApplication;
  let token: (id: string) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const owner = randomUUID();
  const staff = randomUUID();
  const buyer = randomUUID();
  let a: string;
  let b: string;
  let a2: string;

  const get = async (path: string, user?: string) => {
    const r = request(app.getHttpServer()).get(path);
    return user ? r.set('Authorization', `Bearer ${await token(user)}`) : r;
  };

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [OwnerCheckController],
      providers: [PrismaService, { provide: JWKS, useValue: auth.jwks }, AuthGuard, StoreAccessGuard],
    })
      .overrideProvider(JWKS)
      .useValue(auth.jwks)
      .compile();
    app = setup(moduleRef.createNestApplication());
    await app.init();
    // Stores of its own: borrowing seeded ones let parallel files delete them (and their members) mid-test.
    const { rows } = await db.query<{ id: string }>(
      `insert into stores (slug, name, category, address, status, updated_at)
       select 'e2e-store-access-' || n || '-' || $1, 'Quán thử ' || n, 'bakery', '1 Test', 'DRAFT', now()
       from generate_series(1, 3) n order by n returning id`,
      [owner],
    );
    [a, b, a2] = rows.map((r) => r.id);
    await db.query(
      `insert into store_members (store_id, user_id, role) values ($1,$2,'owner'),($1,$3,'staff'),($4,$2,'staff')`,
      [a, owner, staff, a2],
    );
  });

  afterAll(async () => {
    await db.query('delete from store_members where user_id = any($1)', [[owner, staff, buyer]]);
    await db.query('delete from stores where id = any($1)', [[a, b, a2]]);
    await db.end();
    await app.close();
  });

  it('asks for a token', async () => {
    expect((await get(`/store/${a}`)).status).toBe(401);
  });

  it('refuses a signed-in user who is not a member', async () => {
    const res = await get(`/store/${a}`, buyer);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('refuses staff of store A reading store B, and answers the same for a store that does not exist', async () => {
    const other = await get(`/store/${b}`, staff);
    const missing = await get(`/store/${randomUUID()}`, staff);
    expect(other.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(other.body);
  });

  it('rejects an id that is not a uuid', async () => {
    expect((await get('/store/nope', staff)).status).toBe(400);
  });

  it('shows the store card with the caller role', async () => {
    const o = await get(`/store/${a}`, owner);
    expect(o.status).toBe(200);
    expect(o.body).toMatchObject({ id: a, role: 'owner' });
    expect(Object.keys(o.body).sort()).toEqual(['address', 'district', 'id', 'name', 'role', 'slug', 'status']);
    expect((await get(`/store/${a}`, staff)).body.role).toBe('staff');
  });

  it('lists the stores of a member by name in /me, and none for a buyer', async () => {
    const me = await get('/me', owner);
    expect(me.body.stores).toHaveLength(2);
    const names = me.body.stores.map((s: { name: string }) => s.name);
    expect(names).toEqual([...names].sort((x, y) => x.localeCompare(y)));
    expect(me.body.stores.find((s: { id: string }) => s.id === a2).role).toBe('staff');
    expect((await get('/me', buyer)).body.stores).toEqual([]);
  });

  it('keeps owner-only routes closed to staff', async () => {
    expect((await get(`/store/${a}/owner-check`, staff)).status).toBe(403);
    expect((await get(`/store/${a2}/owner-check`, owner)).status).toBe(403);
    expect((await get(`/store/${a}/owner-check`, owner)).status).toBe(200);
  });
});
