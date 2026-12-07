import { createHmac, timingSafeEqual } from 'node:crypto';

// VNPay API v2.1.0 signing, as in VNPay's Node sample (`sortObject` + `querystring.stringify(..., { encode: false })`):
// keys sorted, each value percent-encoded with spaces as '+', joined `k=v&k=v`, HMAC-SHA512 over that string, hex.
// The same string is the payment URL's query, so what VNPay receives is exactly what was signed.

const encode = (v: string) => encodeURIComponent(v).replace(/%20/g, '+');

/** Sorted, VNPay-encoded `key=value&...`: the signed data and the URL query. */
export function vnpQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${encode(k)}=${encode(params[k]!)}`)
    .join('&');
}

export const vnpSign = (query: string, secret: string) => createHmac('sha512', secret).update(query, 'utf8').digest('hex');

/** The URL to send the buyer to: the query plus its signature. */
export function vnpPayUrl(base: string, params: Record<string, string>, secret: string): string {
  const query = vnpQuery(params);
  return `${base}?${query}&vnp_SecureHash=${vnpSign(query, secret)}`;
}

/** The `vnp_` fields of a callback that VNPay signed (everything but the hash fields). Non-strings are dropped,
 *  so a duplicated or nested parameter breaks the signature instead of slipping through. */
export function vnpSignedFields(query: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) {
    if (k.startsWith('vnp_') && k !== 'vnp_SecureHash' && k !== 'vnp_SecureHashType' && typeof v === 'string') fields[k] = v;
  }
  return fields;
}

/** True when a callback's `vnp_SecureHash` matches its fields (constant-time compare, hex case ignored). */
export function vnpVerify(query: Record<string, unknown>, secret: string): boolean {
  const given = typeof query.vnp_SecureHash === 'string' ? query.vnp_SecureHash.toLowerCase() : '';
  const expected = vnpSign(vnpQuery(vnpSignedFields(query)), secret);
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/** `yyyyMMddHHmmss` in Vietnam time (GMT+7), the format of vnp_CreateDate and vnp_ExpireDate. */
export function vnpDate(d: Date): string {
  return new Date(d.getTime() + 7 * 3_600_000).toISOString().slice(0, 19).replace(/[-T:]/g, '');
}

/** VNPay's answers to an IPN call. */
export const IPN = {
  ok: { RspCode: '00', Message: 'Confirm Success' },
  notFound: { RspCode: '01', Message: 'Order not found' },
  alreadyConfirmed: { RspCode: '02', Message: 'Order already confirmed' },
  badAmount: { RspCode: '04', Message: 'Invalid amount' },
  badSignature: { RspCode: '97', Message: 'Invalid signature' },
  unknown: { RspCode: '99', Message: 'Unknown error' },
} as const;
