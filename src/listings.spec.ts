import { parseDay, parseListingCreate, parseListingPatch } from './listings.js';

const now = new Date('2026-12-07T03:00:00Z'); // 10:00 in Vietnam

describe('parseListingCreate', () => {
  it('reads a template, a day, a quantity and a VN pickup window', () => {
    expect(
      parseListingCreate(
        {
          templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
          date: '2026-12-07',
          quantity: 5,
          pickupStart: '18:00',
          pickupEnd: '20:30',
        },
        now,
      ),
    ).toEqual({
      templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
      date: '2026-12-07',
      quantity: 5,
      pickupStart: new Date('2026-12-07T11:00:00Z'),
      pickupEnd: new Date('2026-12-07T13:30:00Z'),
    });
  });

  it.each([
    [
      {
        date: '2026-12-07',
        quantity: 5,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      },
      'templateId',
    ],
    [
      {
        templateId: 'x',
        date: '2026-12-07',
        quantity: 5,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      },
      'templateId',
    ],
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2026-12-06',
        quantity: 5,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      },
      'date',
    ],
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2027-02-01',
        quantity: 5,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      },
      'date',
    ],
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2026-12-07',
        quantity: 0,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      },
      'quantity',
    ],
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2026-12-07',
        quantity: 201,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      },
      'quantity',
    ],
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2026-12-07',
        quantity: 5,
        pickupStart: '24:00',
        pickupEnd: '20:00',
      },
      'pickupStart',
    ],
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2026-12-07',
        quantity: 5,
        pickupStart: '20:00',
        pickupEnd: '20:00',
      },
      'pickupEnd',
    ],
    // 10:10 now + 15 min cutoff: a 10:20 pickup could never be booked
    [
      {
        templateId: 'a1b2c3d4-0000-4000-8000-000000000000',
        date: '2026-12-07',
        quantity: 5,
        pickupStart: '10:10',
        pickupEnd: '11:00',
      },
      'pickupStart',
    ],
  ])('refuses %j (%s)', (body, field) => {
    expect(() => parseListingCreate(body, now)).toThrow(new RegExp(field));
  });
});

describe('parseListingPatch', () => {
  const listing = {
    serviceDate: '2026-12-07',
    pickupStart: new Date('2026-12-07T11:00:00Z'),
    pickupEnd: new Date('2026-12-07T13:00:00Z'),
  };

  it('keeps what is not sent and checks the window it ends up with', () => {
    expect(parseListingPatch({ quantity: 8 }, listing, now)).toEqual({
      quantity: 8,
      pickupStart: null,
      pickupEnd: null,
    });
    expect(parseListingPatch({ pickupEnd: '21:00' }, listing, now)).toEqual({
      quantity: null,
      pickupStart: listing.pickupStart,
      pickupEnd: new Date('2026-12-07T14:00:00Z'),
    });
    expect(() =>
      parseListingPatch({ pickupEnd: '17:00' }, listing, now),
    ).toThrow(/pickupEnd/);
    expect(() => parseListingPatch({}, listing, now)).toThrow(
      /nothing to change/,
    );
  });
});

describe('parseDay', () => {
  it('defaults to the fallback and refuses impossible dates', () => {
    expect(parseDay(undefined, 'date', '2026-12-07')).toBe('2026-12-07');
    expect(parseDay('2026-12-08', 'date', '2026-12-07')).toBe('2026-12-08');
    expect(() => parseDay('2026-02-31', 'date', '2026-12-07')).toThrow(/date/);
    expect(() => parseDay(20261207, 'date', '2026-12-07')).toThrow(/date/);
  });
});
