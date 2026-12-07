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

// Refund (vnp_Command=refund) on VNPay's merchant API: JSON in and out, each signed over its fields joined by '|'
// in the order VNPay's docs fix.
const REFUND_REQUEST_FIELDS = [
  'vnp_RequestId', 'vnp_Version', 'vnp_Command', 'vnp_TmnCode', 'vnp_TransactionType', 'vnp_TxnRef', 'vnp_Amount',
  'vnp_TransactionNo', 'vnp_TransactionDate', 'vnp_CreateBy', 'vnp_CreateDate', 'vnp_IpAddr', 'vnp_OrderInfo',
] as const;
const REFUND_RESPONSE_FIELDS = [
  'vnp_ResponseId', 'vnp_Command', 'vnp_ResponseCode', 'vnp_Message', 'vnp_TmnCode', 'vnp_TxnRef', 'vnp_Amount',
  'vnp_BankCode', 'vnp_PayDate', 'vnp_TransactionNo', 'vnp_TransactionType', 'vnp_TransactionStatus', 'vnp_OrderInfo',
] as const;

/** A field as text: strings and numbers as they are, anything else (missing, objects) as empty. */
const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

const pipeSign = (fields: readonly string[], values: Record<string, unknown>, secret: string) =>
  vnpSign(fields.map((f) => text(values[f])).join('|'), secret);

export type RefundRequest = Record<(typeof REFUND_REQUEST_FIELDS)[number], string>;

/** The signed JSON body of a full refund request. */
export function vnpRefundBody(request: RefundRequest, secret: string): RefundRequest & { vnp_SecureHash: string } {
  return { ...request, vnp_SecureHash: pipeSign(REFUND_REQUEST_FIELDS, request, secret) };
}

/** True when VNPay's refund answer carries a valid signature. */
export function vnpVerifyRefundResponse(response: Record<string, unknown>, secret: string): boolean {
  const given = typeof response.vnp_SecureHash === 'string' ? response.vnp_SecureHash.toLowerCase() : '';
  const expected = pipeSign(REFUND_RESPONSE_FIELDS, response, secret);
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export { REFUND_RESPONSE_FIELDS, pipeSign as vnpPipeSign };
