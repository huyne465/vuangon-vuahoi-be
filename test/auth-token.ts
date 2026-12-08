// Stands in for Supabase Auth in e2e tests: a local ES256 key signs tokens, the app trusts its JWKS.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { loadConfig } from '../src/config.js';

export async function testAuth() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256' };
  return {
    jwks: createLocalJWKSet({ keys: [jwk] }),
    token: (userId: string, opts: { aal?: 'aal1' | 'aal2'; amr?: { method: string; timestamp: number }[] } = {}) =>
      new SignJWT({ email: `${userId}@example.com`, role: 'authenticated', aal: opts.aal ?? 'aal1', ...(opts.amr ? { amr: opts.amr } : {}) })
        .setProtectedHeader({ alg: 'ES256', kid: 'test' })
        .setSubject(userId)
        .setIssuer(loadConfig().authIssuer)
        .setAudience('authenticated')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey),
  };
}
