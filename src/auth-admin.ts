import { loadConfig } from './config.js';

/** Deletes a user in Supabase Auth. Treats "already gone" as success; throws on anything else. */
export interface AuthAdmin {
  deleteUser(id: string): Promise<void>;
}

/** The client, or null while SUPABASE_SECRET_KEY is not set. */
export const AUTH_ADMIN = Symbol('AUTH_ADMIN');

export class SupabaseAuthAdmin implements AuthAdmin {
  constructor(private readonly cfg: { url: string; secretKey: string }) {}

  async deleteUser(id: string): Promise<void> {
    const res = await fetch(`${this.cfg.url}/auth/v1/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      // New sb_secret_ keys go on `apikey` only: as a Bearer token Supabase parses them as a JWT and rejects them.
      headers: { apikey: this.cfg.secretKey },
      signal: AbortSignal.timeout(10_000),
    });
    // Status only: never the key or the body.
    if (!res.ok && res.status !== 404) throw new Error(`supabase auth responded ${res.status}`);
  }
}

export const authAdminProvider = {
  provide: AUTH_ADMIN,
  useFactory: (): AuthAdmin | null => {
    const cfg = loadConfig().authAdmin;
    return cfg ? new SupabaseAuthAdmin(cfg) : null;
  },
};
