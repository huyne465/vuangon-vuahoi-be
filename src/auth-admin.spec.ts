import { SupabaseAuthAdmin } from './auth-admin.js';

describe('SupabaseAuthAdmin', () => {
  const cfg = { url: 'https://abc.supabase.co', secretKey: 'sb_secret_x' };
  afterEach(() => vi.unstubAllGlobals());

  it('calls the admin API with the secret key and treats 404 as already deleted', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    await new SupabaseAuthAdmin(cfg).deleteUser('u1');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://abc.supabase.co/auth/v1/admin/users/u1');
    expect(init.method).toBe('DELETE');
    expect(init.headers).toEqual({ apikey: 'sb_secret_x', Authorization: 'Bearer sb_secret_x' });
  });

  it('throws on other failures without the key in the message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    const err = await new SupabaseAuthAdmin(cfg).deleteUser('u1').catch((e: Error) => e);
    expect((err as Error).message).toBe('supabase auth responded 500');
  });
});
