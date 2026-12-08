import { HOLD_MINUTES, MAX_BAGS_PER_BOOKING, newCode, newQrToken, parseIdempotencyKey, parseReservationRequest } from './reservations.js';

const listingId = '6f1c2f2e-8d3b-4a57-9a51-0f1e2d3c4b5a';

describe('parseReservationRequest', () => {
  it('takes a listing id and 1 to 3 bags', () => {
    expect(parseReservationRequest({ listingId, quantity: 3 })).toEqual({ listingId, quantity: 3 });
  });

  it.each([0, 4, 1.5, '2', null])('rejects quantity %s', (quantity) => {
    expect(() => parseReservationRequest({ listingId, quantity })).toThrow(/quantity/);
  });

  it('rejects a missing body or a listing id that is not a UUID', () => {
    expect(() => parseReservationRequest(undefined)).toThrow(/listingId/);
    expect(() => parseReservationRequest({ listingId: "1' OR 1=1", quantity: 1 })).toThrow(/listingId/);
  });
});

describe('parseIdempotencyKey', () => {
  it('accepts a UUID and refuses a missing, blank or oversized key', () => {
    expect(parseIdempotencyKey(listingId)).toBe(listingId);
    for (const bad of [undefined, '', ' ', 'x'.repeat(101), ['a', 'b']]) expect(() => parseIdempotencyKey(bad)).toThrow();
  });
});

describe('ticket codes', () => {
  it('are 8 characters a person can read out without mixing up 0/O or 1/I', () => {
    const codes = Array.from({ length: 500 }, newCode);
    for (const code of codes) expect(code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('QR tokens carry 256 random bits', () => {
    expect(newQrToken()).toMatch(/^[\w-]{43}$/);
  });
});

describe('booking rules', () => {
  it('holds last 5 minutes and a booking is 1 to 3 bags', () => {
    expect(HOLD_MINUTES).toBe(5);
    expect(MAX_BAGS_PER_BOOKING).toBe(3);
  });
});
