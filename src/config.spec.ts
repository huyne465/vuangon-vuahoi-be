import { loadConfig } from './config.js';

const DB = 'postgresql://postgres:pw@localhost:5432/vnvh';
const ENV = { DATABASE_URL: DB, SUPABASE_URL: 'https://abc.supabase.co' };

describe('loadConfig', () => {
  it('reads the environment and defaults PORT to 3000', () => {
    expect(loadConfig(ENV)).toEqual({
      port: 3000,
      databaseUrl: DB,
      mediaUrl: 'https://abc.supabase.co/storage/v1/object/public/media',
      authIssuer: 'https://abc.supabase.co/auth/v1',
      paymentsMode: 'off',
    });
  });

  it('accepts PAYMENTS_MODE off or sandbox and rejects anything else', () => {
    expect(loadConfig({ ...ENV, PAYMENTS_MODE: 'sandbox' }).paymentsMode).toBe('sandbox');
    expect(loadConfig({ ...ENV, PAYMENTS_MODE: 'off' }).paymentsMode).toBe('off');
    for (const bad of ['', 'Sandbox', 'on', 'live', 'sandbox ']) expect(() => loadConfig({ ...ENV, PAYMENTS_MODE: bad })).toThrow(/PAYMENTS_MODE/);
  });

  it('enables account deletion only when SUPABASE_SECRET_KEY is set', () => {
    expect(loadConfig(ENV).authAdmin).toBeUndefined();
    expect(loadConfig({ ...ENV, SUPABASE_SECRET_KEY: 'sb_secret_x' }).authAdmin).toEqual({ url: 'https://abc.supabase.co', secretKey: 'sb_secret_x' });
  });

  it('uses the PORT the platform injects', () => {
    expect(loadConfig({ ...ENV, PORT: '8080' }).port).toBe(8080);
  });

  it('fails fast when DATABASE_URL is missing or not postgres', () => {
    expect(() => loadConfig({ ...ENV, DATABASE_URL: undefined })).toThrow('DATABASE_URL is not set');
    expect(() => loadConfig({ ...ENV, DATABASE_URL: 'mysql://x' })).toThrow('DATABASE_URL must start with');
    expect(() => loadConfig({ ...ENV, DATABASE_URL: `"${DB}"` })).toThrow('DATABASE_URL must start with');
  });

  it('needs SUPABASE_URL for image links, tolerating a trailing slash', () => {
    expect(() => loadConfig({ DATABASE_URL: DB })).toThrow('SUPABASE_URL');
    expect(loadConfig({ ...ENV, SUPABASE_URL: 'https://abc.supabase.co/' }).mediaUrl).toBe(
      'https://abc.supabase.co/storage/v1/object/public/media',
    );
  });

  it('rejects a PORT that is not a valid port number', () => {
    expect(() => loadConfig({ ...ENV, PORT: 'abc' })).toThrow('PORT');
    expect(() => loadConfig({ ...ENV, PORT: '70000' })).toThrow('PORT');
  });

  it('never echoes secret values in its error', () => {
    let message = '';
    try {
      loadConfig({ ...ENV, DATABASE_URL: 'mysql://user:s3cret@host' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('s3cret');
  });
});
