import { createHmac } from 'node:crypto';
import {
  REFUND_RESPONSE_FIELDS,
  vnpDate,
  vnpPayUrl,
  vnpPipeSign,
  vnpQuery,
  vnpRefundBody,
  vnpSign,
  vnpVerify,
  vnpVerifyRefundResponse,
} from './vnpay.js';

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

describe('refund signing', () => {
  const request = {
    vnp_RequestId: 'req1', vnp_Version: '2.1.0', vnp_Command: 'refund', vnp_TmnCode: 'TESTTMN1', vnp_TransactionType: '02',
    vnp_TxnRef: 'abc', vnp_Amount: '6000000', vnp_TransactionNo: '14000000', vnp_TransactionDate: '20261207170000',
    vnp_CreateBy: 'job', vnp_CreateDate: '20261207180000', vnp_IpAddr: '127.0.0.1', vnp_OrderInfo: 'Hoan tien abc',
  };

  it('signs the request fields joined by | in VNPay order', () => {
    const body = vnpRefundBody(request, secret);
    const data = 'req1|2.1.0|refund|TESTTMN1|02|abc|6000000|14000000|20261207170000|job|20261207180000|127.0.0.1|Hoan tien abc';
    expect(body.vnp_SecureHash).toBe(createHmac('sha512', secret).update(data).digest('hex'));
  });

  it('accepts a correctly signed answer and rejects a forged one', () => {
    const answer: Record<string, string> = {
      vnp_ResponseId: 'r1', vnp_Command: 'refund', vnp_ResponseCode: '00', vnp_Message: 'Refund success', vnp_TmnCode: 'TESTTMN1',
      vnp_TxnRef: 'abc', vnp_Amount: '6000000', vnp_BankCode: 'NCB', vnp_PayDate: '20261207180001', vnp_TransactionNo: '14000001',
      vnp_TransactionType: '02', vnp_TransactionStatus: '05', vnp_OrderInfo: 'Hoan tien abc',
    };
    answer.vnp_SecureHash = vnpPipeSign(REFUND_RESPONSE_FIELDS, answer, secret);
    expect(vnpVerifyRefundResponse(answer, secret)).toBe(true);
    expect(vnpVerifyRefundResponse({ ...answer, vnp_ResponseCode: '91' }, secret)).toBe(false);
    expect(vnpVerifyRefundResponse({ ...answer, vnp_SecureHash: undefined }, secret)).toBe(false);
  });
});
