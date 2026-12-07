// Needs a migrated Postgres in DATABASE_URL (CI service, or the local docker container).
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { setup } from '../src/setup.js';

async function createApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = setup(moduleRef.createNestApplication());
  await app.init();
  return app;
}

describe('app (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(() => app.close());

  it('GET /health reports the database as reachable', () =>
    request(app.getHttpServer()).get('/health').expect(200, { status: 'ok', db: 'ok' }));

  it('answers unknown routes with the {code, message} error shape', async () => {
    const res = await request(app.getHttpServer()).get('/nope').expect(404);
    expect(res.body).toEqual({ code: 'NOT_FOUND', message: expect.any(String) });
  });

  it('serves the OpenAPI document behind /docs', async () => {
    const res = await request(app.getHttpServer()).get('/docs-json').expect(200);
    expect(res.body.paths).toHaveProperty('/health');
  });
});

describe('GET /health without a database', () => {
  let app: INestApplication;
  const saved = process.env.DATABASE_URL;
  beforeAll(async () => {
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:1/none';
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = saved;
  });

  it('returns 503 so the platform keeps the previous deploy', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(503);
    expect(res.body).toEqual({ code: 'SERVICE_UNAVAILABLE', message: 'database unreachable' });
  });
});
