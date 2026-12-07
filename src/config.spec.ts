import { loadConfig } from './config.js';

const DB = 'postgresql://postgres:pw@localhost:5432/vnvh';

describe('loadConfig', () => {
  it('reads DATABASE_URL and defaults PORT to 3000', () => {
    expect(loadConfig({ DATABASE_URL: DB })).toEqual({ port: 3000, databaseUrl: DB });
  });

  it('uses the PORT the platform injects', () => {
    expect(loadConfig({ DATABASE_URL: DB, PORT: '8080' }).port).toBe(8080);
  });

  it('fails fast when DATABASE_URL is missing or not postgres', () => {
    expect(() => loadConfig({})).toThrow('DATABASE_URL is not set');
    expect(() => loadConfig({ DATABASE_URL: 'mysql://x' })).toThrow('DATABASE_URL must start with');
    expect(() => loadConfig({ DATABASE_URL: `"${DB}"` })).toThrow('DATABASE_URL must start with');
  });

  it('rejects a PORT that is not a valid port number', () => {
    expect(() => loadConfig({ DATABASE_URL: DB, PORT: 'abc' })).toThrow('PORT');
    expect(() => loadConfig({ DATABASE_URL: DB, PORT: '70000' })).toThrow('PORT');
  });

  it('never echoes secret values in its error', () => {
    let message = '';
    try {
      loadConfig({ DATABASE_URL: 'mysql://user:s3cret@host' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('s3cret');
  });
});
