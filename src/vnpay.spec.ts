import { createHmac } from 'node:crypto';
import { vnpDate, vnpPayUrl, vnpQuery, vnpSign, vnpVerify } from './vnpay.js';

const secret = 'TESTSECRET';

describe('vnpQuery', () => {
  it('sorts keys and encodes values like VNPay: spaces as +, reserved characters percent-encoded', () => {
    expect(vnpQuery({ vnp_TxnRef: 'abc', vnp_Amount: '1500000', vnp_OrderInfo: 'Thanh toan ve 7K3M9QXP' })).toBe(
      'vnp_Amount=1500000&vnp_OrderInfo=Thanh+toan+ve+7K3M9QXP&vnp_TxnRef=abc',
    );
    expect(vnpQuery({ vnp_ReturnUrl: 'https://api.test/payments/vnpay/return?a=1&b=2' })).toBe(
      'vnp_ReturnUrl=https%3A%2F%2Fapi.test%2Fpayments%2Fvnpay%2Freturn%3Fa%3D1%26b%3D2',
    );
  });
});

describe('vnpSign / vnpPayUrl', () => {
  it('is HMAC-SHA512 hex over the encoded query', () => {
    const query = 'vnp_Amount=1500000&vnp_TxnRef=abc';
    expect(vnpSign(query, secret)).toBe(createHmac('sha512', secret).update(query).digest('hex'));
    expect(vnpSign(query, secret)).toMatch(/^[0-9a-f]{128}$/);
  });

  it('appends the signature of exactly the query it sends', () => {
    const url = new URL(vnpPayUrl('https://sandbox.test/pay', { vnp_TxnRef: 'abc', vnp_Amount: '1500000' }, secret));
    const hash = url.searchParams.get('vnp_SecureHash');
    expect(hash).toBe(vnpSign('vnp_Amount=1500000&vnp_TxnRef=abc', secret));
  });
});

describe('vnpVerify', () => {
  // A callback as Express hands it over: decoded values.
  const fields = { vnp_TxnRef: 'abc', vnp_Amount: '1500000', vnp_OrderInfo: 'Thanh toan ve 7K3M9QXP', vnp_ResponseCode: '00' };
  const signed = { ...fields, vnp_SecureHashType: 'HmacSHA512', vnp_SecureHash: vnpSign(vnpQuery(fields), secret) };

  it('accepts a correctly signed callback, in either hex case', () => {
    expect(vnpVerify(signed, secret)).toBe(true);
    expect(vnpVerify({ ...signed, vnp_SecureHash: signed.vnp_SecureHash.toUpperCase() }, secret)).toBe(true);
  });

  it('rejects a tampered field, a wrong secret, a missing or malformed hash, a duplicated field', () => {
    expect(vnpVerify({ ...signed, vnp_Amount: '100' }, secret)).toBe(false);
    expect(vnpVerify(signed, 'OTHER')).toBe(false);
    expect(vnpVerify({ ...fields }, secret)).toBe(false);
    expect(vnpVerify({ ...signed, vnp_SecureHash: 'abc' }, secret)).toBe(false);
    expect(vnpVerify({ ...signed, vnp_ResponseCode: ['00', '24'] }, secret)).toBe(false);
  });

  it('ignores non-vnp parameters', () => {
    expect(vnpVerify({ ...signed, utm_source: 'x' }, secret)).toBe(true);
  });
});

describe('vnpDate', () => {
  it('is yyyyMMddHHmmss in Vietnam time, across midnight', () => {
    expect(vnpDate(new Date('2026-12-07T10:05:09Z'))).toBe('20261207170509');
    expect(vnpDate(new Date('2026-12-07T17:30:00Z'))).toBe('20261208003000');
  });
});
