// Seller sign-up against a real Postgres; both buckets are faked.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { MEDIA_STORAGE } from '../src/media-storage.js';
import { APPLICATION_STORAGE, type ApplicationStorage } from '../src/store-applications.js';
import { setup } from '../src/setup.js';
import { testAuth } from './auth-token.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

class FakeStorage implements ApplicationStorage {
  puts = new Map<string, Buffer>();
  async put(key: string, body: Buffer) {
    this.puts.set(key, body);
  }
  async get(key: string) {
    return this.puts.get(key)!;
  }
  async signedUrl(key: string) {
    return `https://fake.test/sign/${key}?token=t`;
  }
}

describe('store applications (e2e)', () => {
  let app: INestApplication;
  let token: (id: string, opts?: { aal?: 'aal1' | 'aal2' }) => Promise<string>;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const storage = new FakeStorage();
  const media = new Map<string, Buffer>();
  const [alice, bob, admin, plain] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const bearer = async (u: string, aal: 'aal1' | 'aal2' = 'aal1') => `Bearer ${await token(u, { aal })}`;

  const submit = async (user: string, name = 'Tiệm Bánh Đà Lạt', photos = 1) => {
    const req = request(app.getHttpServer())
      .post('/me/store-applications')
      .set('Authorization', await bearer(user))
      .field('name', name)
      .field('category', 'bakery')
      .field('address', '12 Lê Lợi, Quận 1')
      .field('district', 'Quận 1')
      .field('phone', '0912345678')
      .field('taxCode', '0312345678');
    for (let i = 0; i < photos; i++) req.attach('photos', fixture(i % 2 ? 'bag.png' : 'bag.jpg'), { filename: `p${i}.jpg` });
    return req;
  };
  const adminCall = async (method: 'get' | 'post', path: string, body?: object, user = admin, aal: 'aal1' | 'aal2' = 'aal2') => {
    const r = request(app.getHttpServer())[method](path).set('Authorization', await bearer(user, aal));
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    const auth = await testAuth();
    token = auth.token;
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS).useValue(auth.jwks)
      .overrideProvider(APPLICATION_STORAGE).useValue(storage)
      .overrideProvider(MEDIA_STORAGE).useValue({ put: async (k: string, b: Buffer) => void media.set(k, b) })
      .compile();
    app = setup(ref.createNestApplication());
    await app.init();
    for (const id of [alice, bob, admin, plain])
      await db.query(`INSERT INTO profiles (id, full_name, phone, is_admin, updated_at) VALUES ($1, $3, '+84912345678', $2, now())`, [id, id === admin, `Applicant ${id}`]);
  });

  afterAll(async () => {
    await app.close();
    await db.query('DELETE FROM stores WHERE id IN (SELECT store_id FROM store_applications WHERE user_id = ANY($1))', [[alice, bob]]); // cascades members
    await db.query('DELETE FROM store_applications WHERE user_id = ANY($1)', [[alice, bob]]);
    await db.query('DELETE FROM profiles WHERE id = ANY($1)', [[alice, bob, admin, plain]]);
    await db.end();
  });

  it('validates the form and the photos', async () => {
    const noPhoto = await submit(plain, 'Tiệm', 0);
    expect(noPhoto.status).toBe(400);
    expect(noPhoto.body.code).toBe('BAD_PHOTO');
    const shortName = await submit(plain, 'x');
    expect(shortName.status).toBe(400);
    expect(shortName.body.code).toBe('BAD_REQUEST');
    expect((await submit(plain, 'Tiệm Bốn', 4)).status).toBe(400);
  });

  it('has no application before one is sent', async () => {
    const res = await request(app.getHttpServer()).get('/me/store-applications/latest').set('Authorization', await bearer(plain));
    expect(res.body).toEqual({ application: null });
  });

  it('submit, duplicate 409, approve, ALREADY_SELLER 409', async () => {
    const sent = await submit(alice, 'Tiệm Bánh Đà Lạt', 2);
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ status: 'pending', name: 'Tiệm Bánh Đà Lạt', category: 'bakery', district: 'Quận 1', phone: '0912345678', taxCode: '0312345678', adminNote: null, storeId: null });
    expect(sent.body.photoUrls).toHaveLength(2);
    expect([...storage.puts.keys()].filter((k) => k.startsWith(`${sent.body.id}/`))).toHaveLength(2);

    const dup = await submit(alice);
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('APPLICATION_PENDING');
    const latest = await request(app.getHttpServer()).get('/me/store-applications/latest').set('Authorization', await bearer(alice));
    expect(latest.body.application.id).toBe(sent.body.id);

    const list = await adminCall('get', '/admin/store-applications?status=pending');
    expect(list.status).toBe(200);
    const item = list.body.items.find((i: { id: string }) => i.id === sent.body.id);
    expect(item.applicant).toEqual({ id: alice, email: `${alice}@example.com`, fullName: `Applicant ${alice}` });

    const bad = await adminCall('post', `/admin/store-applications/${sent.body.id}/approve`, { lat: 200 });
    expect(bad.status).toBe(400);
    const ok = await adminCall('post', `/admin/store-applications/${sent.body.id}/approve`, { lat: 10.77, lng: 106.7, commissionBps: 800 });
    expect(ok.status).toBe(200);
    expect(ok.body.application).toMatchObject({ status: 'approved', storeId: ok.body.store.id });
    expect(ok.body.store).toMatchObject({ name: 'Tiệm Bánh Đà Lạt', status: 'ACTIVE' });
    expect(ok.body.store.slug).toMatch(/^tiem-banh-da-lat-[a-z0-9]{4}$/);

    const { rows: [s] } = await db.query('SELECT status, commission_bps, lat, cover_path FROM stores WHERE id = $1', [ok.body.store.id]);
    expect(s).toMatchObject({ status: 'ACTIVE', commission_bps: 800, lat: 10.77 });
    for (const size of ['sm', 'md', 'lg']) expect(media.has(`${s.cover_path}/${size}.webp`)).toBe(true);
    const { rows: [m] } = await db.query('SELECT role FROM store_members WHERE store_id = $1 AND user_id = $2', [ok.body.store.id, alice]);
    expect(m.role).toBe('owner');

    const me = await request(app.getHttpServer()).get('/me').set('Authorization', await bearer(alice));
    expect(me.body.stores).toEqual([{ id: ok.body.store.id, slug: ok.body.store.slug, name: 'Tiệm Bánh Đà Lạt', role: 'owner' }]);

    const again = await submit(alice, 'Tiệm Hai');
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_SELLER');
    const twice = await adminCall('post', `/admin/store-applications/${sent.body.id}/approve`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('NOT_PENDING');
  });

  it('reject needs a note, then the user can resubmit', async () => {
    const sent = await submit(bob, 'Quán Chay Bob');
    const id = sent.body.id as string;
    expect((await adminCall('post', `/admin/store-applications/${id}/reject`, {})).status).toBe(400);
    const rej = await adminCall('post', `/admin/store-applications/${id}/reject`, { note: 'Ảnh mờ' });
    expect(rej.status).toBe(200);
    expect(rej.body).toMatchObject({ status: 'rejected', adminNote: 'Ảnh mờ' });
    expect(rej.body.reviewedAt).not.toBeNull();

    const latest = await request(app.getHttpServer()).get('/me/store-applications/latest').set('Authorization', await bearer(bob));
    expect(latest.body.application).toMatchObject({ status: 'rejected', adminNote: 'Ảnh mờ' });

    const notPending = await adminCall('post', `/admin/store-applications/${id}/reject`, { note: 'lại' });
    expect(notPending.status).toBe(409);
    expect(notPending.body.code).toBe('NOT_PENDING');

    expect((await submit(bob, 'Quán Chay Bob 2')).status).toBe(201);
  });

  it('lists newest first with a cursor, and only for admins', async () => {
    const page = await adminCall('get', '/admin/store-applications');
    expect(page.status).toBe(200);
    expect(page.body).toHaveProperty('nextCursor');
    const dates = page.body.items.map((i: { createdAt: string }) => i.createdAt);
    expect([...dates].sort((a, b) => b.localeCompare(a))).toEqual(dates);
    expect((await adminCall('get', '/admin/store-applications?status=nope')).status).toBe(400);

    for (const [method, path] of [['get', '/admin/store-applications'], ['post', `/admin/store-applications/${randomUUID()}/approve`]] as const) {
      const res = await adminCall(method, path, method === 'post' ? {} : undefined, plain);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    }
    expect((await adminCall('get', '/admin/store-applications', undefined, admin, 'aal1')).body.code).toBe('MFA_REQUIRED');
  });
});
