import sharp from 'sharp';
import { reverseSale } from './ledger.js';
import { parseDescription, parseNote, renderIssuePhoto } from './issues.js';
import { toReservationDto, type ReservationRow } from './reservations.js';

describe('issue input', () => {
  it('trims the description and bounds it to 1-1000 characters', () => {
    expect(parseDescription('  thiếu món ')).toBe('thiếu món');
    expect(() => parseDescription('   ')).toThrow(/description/);
    expect(() => parseDescription(undefined)).toThrow(/description/);
    expect(() => parseDescription('x'.repeat(1001))).toThrow(/description/);
    expect(parseDescription('x'.repeat(1000))).toHaveLength(1000);
  });

  it('requires a note to reject', () => {
    expect(() => parseNote({})).toThrow(/note/);
    expect(() => parseNote(undefined)).toThrow(/note/);
    expect(parseNote({ note: ' ảnh không rõ ' })).toBe('ảnh không rõ');
  });
});

describe('renderIssuePhoto', () => {
  it('makes a WebP no larger than 1600 px', async () => {
    const big = await sharp({ create: { width: 3200, height: 2000, channels: 3, background: '#c00' } }).png().toBuffer();
    const meta = await sharp(await renderIssuePhoto(big)).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(1600);
  });

  it('refuses bytes that are not an image with BAD_PHOTO', async () => {
    await expect(renderIssuePhoto(Buffer.from('nope'))).rejects.toMatchObject({ code: 'BAD_PHOTO' });
  });
});

describe('toReservationDto issue', () => {
  const base = {
    id: 'r', code: 'C', qrToken: 't', status: 'picked_up', quantity: 1, unitPrice: 1000, createdAt: new Date(), cancelledAt: null,
    pickedUpAt: null, pickedUpQuantity: null, holdExpiresAt: null,
  };
  const listing = {
    id: 'l', quantityLeft: 1, quantityTotal: 1, pickupStart: new Date(), pickupEnd: new Date(), serviceDate: new Date(), paused: false,
    template: { id: 't', name: 'Bag', description: null, allergens: null, originalPrice: 2000, salePrice: 1000, imagePath: null, store: { id: 's', name: 'S', slug: 's', category: 'bakery', address: 'a', district: null, lat: null, lng: null } },
  };
  const dto = (issue: ReservationRow['issue']) => toReservationDto({ ...base, issue, listing } as unknown as ReservationRow, 'http://m').issue;

  it('is null without a report, hides the note unless rejected', () => {
    expect(dto(undefined)).toBeNull();
    expect(dto({ status: 'pending', adminNote: null })).toEqual({ status: 'pending', note: null });
    expect(dto({ status: 'approved', adminNote: 'x' })).toEqual({ status: 'approved', note: null });
    expect(dto({ status: 'rejected', adminNote: 'không đủ bằng chứng' })).toEqual({ status: 'rejected', note: 'không đủ bằng chứng' });
  });
});

describe('reverseSale', () => {
  const tx = (groups: object[]) => {
    const createMany = vi.fn();
    return { createMany, db: { ledgerEntry: { groupBy: vi.fn().mockResolvedValue(groups), createMany } } as never };
  };

  it('appends a negative line per booked kind', async () => {
    const t = tx([
      { storeId: 's', paymentId: 'p', kind: 'COMMISSION', _sum: { amountVnd: 3000 } },
      { storeId: 's', paymentId: 'p', kind: 'SELLER_PAYABLE', _sum: { amountVnd: 26550 } },
    ]);
    await reverseSale(t.db, 'r');
    expect(t.createMany.mock.calls[0]![0].data).toEqual([
      { storeId: 's', reservationId: 'r', paymentId: 'p', kind: 'COMMISSION', amountVnd: -3000, note: 'ISSUE_REVERSAL' },
      { storeId: 's', reservationId: 'r', paymentId: 'p', kind: 'SELLER_PAYABLE', amountVnd: -26550, note: 'ISSUE_REVERSAL' },
    ]);
  });

  it('writes nothing when no sale was booked or it already nets to 0', async () => {
    const none = tx([]);
    await reverseSale(none.db, 'r');
    const zero = tx([{ storeId: 's', paymentId: 'p', kind: 'COMMISSION', _sum: { amountVnd: 0 } }]);
    await reverseSale(zero.db, 'r');
    expect(none.createMany).not.toHaveBeenCalled();
    expect(zero.createMany).not.toHaveBeenCalled();
  });
});
