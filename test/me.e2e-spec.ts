// Signs tokens with a local ES256 key in place of Supabase's, then calls /me with them.
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import pg from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JWKS } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { setup } from '../src/setup.js';

const issuer = loadConfig().authIssuer;
const userId = randomUUID();

describe('/me (e2e)', () => {
  let app: INestApplication;
  let supabaseKey: CryptoKey;
  let otherKey: CryptoKey;
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  function sign(claims: { sub?: string; iss?: string; aud?: string; exp?: string } = {}, key = supabaseKey) {
    return new SignJWT({ email: 'an@example.com', role: 'authenticated' })
      .setProtectedHeader({ alg: 'ES256', kid: 'test' })
      .setSubject(claims.sub ?? userId)
      .setIssuer(claims.iss ?? issuer)
      .setAudience(claims.aud ?? 'authenticated')
      .setIssuedAt()
      .setExpirationTime(claims.exp ?? '1h')
      .sign(key);
  }

  async function start(jwks: unknown) {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(JWKS)
      .useValue(jwks)
      .compile();
    const started = setup(moduleRef.createNestApplication());
    await started.init();
    return started;
  }

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    supabaseKey = pair.privateKey;
    otherKey = (await generateKeyPair('ES256')).privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test', alg: 'ES256' };
    app = await start(createLocalJWKSet({ keys: [jwk] }));
  });

  afterAll(async () => {
    await app.close();
    await db.query('DELETE FROM profiles WHERE id = $1', [userId]);
    await db.end();
  });

  it('asks for a token', async () => {
    const res = await request(app.getHttpServer()).get('/me').expect(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it.each([
    ['not a JWT', async () => 'abc.def.ghi'],
    ['signed by another key', () => sign({}, otherKey)],
    ['expired', () => sign({ exp: '-1m' })],
    ['from another issuer', () => sign({ iss: 'https://evil.example.com/auth/v1' })],
    ['for another audience', () => sign({ aud: 'anon' })],
  ])('refuses a token %s', async (_, token) => {
    const res = await request(app.getHttpServer())
      .get('/me')
      .set('Authorization', `Bearer ${await token()}`)
      .expect(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('a new user has no profile yet', async () => {
    const res = await request(app.getHttpServer())
      .get('/me')
      .set('Authorization', `Bearer ${await sign()}`)
      .expect(200);
    expect(res.body).toEqual({ id: userId, email: 'an@example.com', isAdmin: false, profile: null, stores: [], rescued: { bags: 0, saved: 0 } });
  });

  it('saves the profile, then updates it in place', async () => {
    const auth = `Bearer ${await sign()}`;
    const put = await request(app.getHttpServer())
      .put('/me/profile')
      .set('Authorization', auth)
      .send({ fullName: ' Nguyễn Văn An ', phone: '0912 345 678', isAdmin: true })
      .expect(200);
    expect(put.body).toEqual({ fullName: 'Nguyễn Văn An', phone: '+84912345678' });

    await request(app.getHttpServer())
      .put('/me/profile')
      .set('Authorization', auth)
      .send({ fullName: 'An Nguyễn', phone: '+84 987 654 321' })
      .expect(200);
    const me = await request(app.getHttpServer()).get('/me').set('Authorization', auth).expect(200);
    expect(me.body).toMatchObject({ isAdmin: false, profile: { fullName: 'An Nguyễn', phone: '+84987654321' } });
  });

  it('refuses a profile with a bad phone number', async () => {
    const res = await request(app.getHttpServer())
      .put('/me/profile')
      .set('Authorization', `Bearer ${await sign()}`)
      .send({ fullName: 'An', phone: '12345' })
      .expect(400);
    expect(res.body.code).toBe('BAD_REQUEST');
  });

  it('says the service is unavailable, not that the token is bad, when the keys cannot be fetched', async () => {
    const offline = await start(async () => {
      throw new TypeError('fetch failed');
    });
    try {
      const res = await request(offline.getHttpServer())
        .get('/me')
        .set('Authorization', `Bearer ${await sign()}`)
        .expect(503);
      expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      await offline.close();
    }
  });
});
