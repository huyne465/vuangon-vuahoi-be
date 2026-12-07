import { ApiError } from './common/api-error.js';
import { parseProfile } from './profile.js';

const badRequest = (body: unknown) => {
  try {
    parseProfile(body);
  } catch (e) {
    return e instanceof ApiError && e.code === 'BAD_REQUEST';
  }
  return false;
};

describe('parseProfile', () => {
  it('trims the name and stores a local phone number as +84', () => {
    expect(parseProfile({ fullName: '  Nguyễn Văn An ', phone: '0912 345 678' })).toEqual({
      fullName: 'Nguyễn Văn An',
      phone: '+84912345678',
    });
  });

  it('accepts +84 and 84 prefixes, dots and dashes', () => {
    expect(parseProfile({ fullName: 'An', phone: '+84 912.345.678' }).phone).toBe('+84912345678');
    expect(parseProfile({ fullName: 'An', phone: '84-912-345-678' }).phone).toBe('+84912345678');
  });

  it('ignores fields it does not know, so a client cannot set isAdmin', () => {
    expect(parseProfile({ fullName: 'An', phone: '0912345678', isAdmin: true })).toEqual({
      fullName: 'An',
      phone: '+84912345678',
    });
  });

  it('rejects a missing or blank name', () => {
    expect(badRequest({ phone: '0912345678' })).toBe(true);
    expect(badRequest({ fullName: '   ', phone: '0912345678' })).toBe(true);
  });

  it('rejects a name longer than 80 characters', () => {
    expect(badRequest({ fullName: 'a'.repeat(81), phone: '0912345678' })).toBe(true);
  });

  it('rejects numbers that are not Vietnamese mobile numbers', () => {
    for (const phone of ['12345', '0212345678', '091234567', '09123456789', '+1 415 555 0100', 912345678]) {
      expect(badRequest({ fullName: 'An', phone })).toBe(true);
    }
  });

  it('rejects a body that is not an object', () => {
    expect(badRequest(null)).toBe(true);
    expect(badRequest('An')).toBe(true);
  });
});
