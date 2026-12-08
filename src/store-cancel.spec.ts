import { latestOtpAt } from './auth.js';
import { renderCancellation } from './reservation-email.js';
import { parseStoreCancel } from './store-cancel.js';

describe('parseStoreCancel', () => {
  it('takes a reason and an optional trimmed note', () => {
    expect(parseStoreCancel({ reason: 'sold_out' })).toEqual({ reason: 'sold_out', note: null });
    expect(parseStoreCancel({ reason: 'other', note: ' hỏng lò ' })).toEqual({ reason: 'other', note: 'hỏng lò' });
  });
  it.each([undefined, {}, { reason: 'bored' }, { reason: 'closed', note: 5 }, { reason: 'closed', note: 'x'.repeat(501) }])('rejects %j', (b) => {
    expect(() => parseStoreCancel(b)).toThrow();
  });
});

describe('latestOtpAt', () => {
  it('picks the newest otp entry and ignores other methods', () => {
    expect(latestOtpAt([{ method: 'password', timestamp: 9 }, { method: 'otp', timestamp: 5 }, { method: 'otp', timestamp: 7 }])).toBe(7);
    expect(latestOtpAt([{ method: 'password', timestamp: 9 }])).toBeNull();
    expect(latestOtpAt(undefined)).toBeNull();
    expect(latestOtpAt([{ method: 'otp', timestamp: 'x' }, null])).toBeNull();
  });
});

describe('renderCancellation', () => {
  const base = { name: 'Lan', bagName: 'Túi bánh', storeName: 'Tiệm A', quantity: 2, reason: 'closed', note: null };
  it('says why, and whether money comes back', () => {
    const paid = renderCancellation({ ...base, refunded: true });
    expect(paid.text).toContain('đóng cửa');
    expect(paid.text).toContain('hoàn lại');
    expect(renderCancellation({ ...base, refunded: false }).text).toContain('chưa thanh toán');
  });
  it('escapes the store note in html', () => {
    expect(renderCancellation({ ...base, refunded: false, note: '<b>x</b>' }).html).not.toContain('<b>x</b>');
  });
});
