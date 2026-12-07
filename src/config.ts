export interface Config {
  port: number;
  databaseUrl: string;
  /** Public URL of the `media` bucket: `<SUPABASE_URL>/storage/v1/object/public/media`. */
  mediaUrl: string;
  /** Supabase Auth: the `iss` of its access tokens; its signing keys are at `<authIssuer>/.well-known/jwks.json`. */
  authIssuer: string;
}

/** Checks the environment at startup so a misconfigured deploy fails before it takes traffic.
 *  Errors name the variable, never its value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const errors: string[] = [];
  const databaseUrl = env.DATABASE_URL ?? '';
  if (!databaseUrl) errors.push('DATABASE_URL is not set');
  else if (!/^postgres(ql)?:\/\//.test(databaseUrl))
    errors.push('DATABASE_URL must start with postgresql:// (no quotes or spaces around it)');
  const supabaseUrl = (env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s"']+$/.test(supabaseUrl)) errors.push('SUPABASE_URL must be an https:// URL');
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('PORT must be 1-65535');
  if (errors.length) throw new Error(`invalid environment: ${errors.join('; ')}`);
  return {
    port,
    databaseUrl,
    mediaUrl: `${supabaseUrl}/storage/v1/object/public/media`,
    authIssuer: `${supabaseUrl}/auth/v1`,
  };
}
