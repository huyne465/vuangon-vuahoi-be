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
  /** VNPay merchant credentials; required (and present) when `paymentsMode` is `sandbox`. */
  vnpay?: VnpayConfig;
  /** This API's public base URL (VNPay's return URL is built from it). */
  apiPublicUrl: string;
  /** Browser origins allowed by CORS (the web admin). */
  corsOrigins: string[];
}

export interface VnpayConfig {
  tmnCode: string;
  hashSecret: string;
  /** Payment page, e.g. https://sandbox.vnpayment.vn/paymentv2/vpcpay.html */
  url: string;
  /** Merchant API (refunds), e.g. https://sandbox.vnpayment.vn/merchant_webapi/api/transaction */
  apiUrl: string;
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
  // Online payments on without merchant credentials is a misconfiguration, not a reason to fall back silently.
  if (paymentsMode === 'sandbox') {
    if (!env.VNP_TMN_CODE) errors.push('VNP_TMN_CODE is required when PAYMENTS_MODE=sandbox');
    if (!env.VNP_HASH_SECRET) errors.push('VNP_HASH_SECRET is required when PAYMENTS_MODE=sandbox');
  }
  const apiPublicUrl = (env.API_PUBLIC_URL ?? 'https://api.vnvh.huybuu.site').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s"']+$/.test(apiPublicUrl)) errors.push('API_PUBLIC_URL must be an https:// URL');
  if (errors.length) throw new Error(`invalid environment: ${errors.join('; ')}`);
  return {
    port,
    databaseUrl,
    mediaUrl: `${supabaseUrl}/storage/v1/object/public/media`,
    authIssuer: `${supabaseUrl}/auth/v1`,
    paymentsMode: paymentsMode as PaymentsMode,
    apiPublicUrl,
    corsOrigins: (env.CORS_ORIGINS ?? 'https://vnvh.huybuu.site,http://localhost:3000,http://localhost:8080').split(',').map((o) => o.trim()).filter(Boolean),
    ...(paymentsMode === 'sandbox' && env.VNP_TMN_CODE && env.VNP_HASH_SECRET
      ? {
          vnpay: {
            tmnCode: env.VNP_TMN_CODE,
            hashSecret: env.VNP_HASH_SECRET,
            url: env.VNP_URL ?? 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
            apiUrl: env.VNP_API_URL ?? 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
          },
        }
      : {}),
    ...(env.SUPABASE_SECRET_KEY ? { authAdmin: { url: supabaseUrl, secretKey: env.SUPABASE_SECRET_KEY } } : {}),
    ...(env.RESEND_API_KEY && env.MAIL_FROM ? { mail: { apiKey: env.RESEND_API_KEY, from: env.MAIL_FROM } } : {}),
  };
}
