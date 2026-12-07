export interface Config {
  port: number;
  databaseUrl: string;
  /** Public URL of the `media` bucket: `<SUPABASE_URL>/storage/v1/object/public/media`. */
  mediaUrl: string;
  /** Supabase Auth: the `iss` of its access tokens; its signing keys are at `<authIssuer>/.well-known/jwks.json`. */
  authIssuer: string;
  /** Booking confirmation emails (Resend). Absent unless both RESEND_API_KEY and MAIL_FROM are set. */
  mail?: MailConfig;
  /** Deleting a Supabase Auth user (DELETE /me). Absent unless SUPABASE_SECRET_KEY is set. */
  authAdmin?: { url: string; secretKey: string };
  /** `off` (default): pay at the store. `sandbox`: bookings are held pending online payment. */
  paymentsMode: PaymentsMode;
}

export type PaymentsMode = 'off' | 'sandbox';

export interface MailConfig {
  apiKey: string;
  /** e.g. `Vừa Ngon Vừa Hời <no-reply@vnvh.huybuu.site>` */
  from: string;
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
  // A typo here must not silently change how money works.
  const paymentsMode = env.PAYMENTS_MODE ?? 'off';
  if (paymentsMode !== 'off' && paymentsMode !== 'sandbox') errors.push("PAYMENTS_MODE must be 'off' or 'sandbox'");
  if (errors.length) throw new Error(`invalid environment: ${errors.join('; ')}`);
  return {
    port,
    databaseUrl,
    mediaUrl: `${supabaseUrl}/storage/v1/object/public/media`,
    authIssuer: `${supabaseUrl}/auth/v1`,
    paymentsMode: paymentsMode as PaymentsMode,
    ...(env.SUPABASE_SECRET_KEY ? { authAdmin: { url: supabaseUrl, secretKey: env.SUPABASE_SECRET_KEY } } : {}),
    ...(env.RESEND_API_KEY && env.MAIL_FROM ? { mail: { apiKey: env.RESEND_API_KEY, from: env.MAIL_FROM } } : {}),
  };
}
