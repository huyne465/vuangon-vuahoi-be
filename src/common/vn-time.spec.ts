import { addDays, vnAt, vnDate } from './vn-time.js';

describe('vnDate', () => {
  it('returns the Vietnam calendar date one second before VN midnight', () => {
    expect(vnDate(new Date('2026-12-07T16:59:59Z'))).toBe('2026-12-07');
  });

  it('rolls over to the next date at VN midnight (17:00 UTC)', () => {
    expect(vnDate(new Date('2026-12-07T17:00:00Z'))).toBe('2026-12-08');
  });
});

describe('vnAt', () => {
  it('converts a VN wall-clock time to the matching UTC instant', () => {
    expect(vnAt('2026-12-07', '18:00').toISOString()).toBe(
      '2026-12-07T11:00:00.000Z',
    );
  });
});

describe('addDays', () => {
  it('crosses month and year boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('goes backwards with a negative count', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});
