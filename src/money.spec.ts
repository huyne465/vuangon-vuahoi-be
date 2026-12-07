import { splitSale } from './money.js';

describe('splitSale', () => {
  it('matches the doc example: 15.000d at 10% -> 1.500 / 225 / 13.275', () => {
    expect(splitSale(15_000, 1000)).toEqual({ commission: 1500, withholding: 225, sellerPayable: 13_275 });
  });

  it('rounds half up on the gross, each part separately', () => {
    // 5 * 1000 bps = 0.5 -> 1 ; withholding 5 * 150 bps = 0.075 -> 0
    expect(splitSale(5, 1000)).toEqual({ commission: 1, withholding: 0, sellerPayable: 4 });
    // 4 * 1000 bps = 0.4 -> 0
    expect(splitSale(4, 1000).commission).toBe(0);
    // 10 * 150 bps = 0.15 -> 0; 34 * 150 bps = 0.51 -> 1; 33 -> 0.495 -> 0
    expect(splitSale(34, 0).withholding).toBe(1);
    expect(splitSale(33, 0).withholding).toBe(0);
  });

  it('handles 0 bps, 100%, zero and tiny amounts', () => {
    expect(splitSale(15_000, 0, 0)).toEqual({ commission: 0, withholding: 0, sellerPayable: 15_000 });
    expect(splitSale(15_000, 10_000, 0)).toEqual({ commission: 15_000, withholding: 0, sellerPayable: 0 });
    expect(splitSale(0, 1000)).toEqual({ commission: 0, withholding: 0, sellerPayable: 0 });
    expect(splitSale(1, 5000, 5000)).toEqual({ commission: 1, withholding: 0, sellerPayable: 0 });
  });

  it('rejects inputs that would lose or invent money', () => {
    expect(() => splitSale(-1, 1000)).toThrow(RangeError);
    expect(() => splitSale(1.5, 1000)).toThrow(RangeError);
    expect(() => splitSale(100, 1000, -1)).toThrow(RangeError);
    expect(() => splitSale(100, 10_001, 0)).toThrow(RangeError);
    expect(() => splitSale(100, 10_000)).toThrow(RangeError); // 100% + 1.5% withholding
    expect(() => splitSale(100, Number.NaN)).toThrow(RangeError);
  });

  it('always sums to the gross with no negative part', () => {
    for (const bps of [0, 1, 500, 999, 1000, 1500, 2500, 5000, 9850]) {
      for (let gross = 0; gross <= 3000; gross++) {
        const { commission, withholding, sellerPayable } = splitSale(gross, bps);
        expect(commission + withholding + sellerPayable).toBe(gross);
        expect(Math.min(commission, withholding, sellerPayable)).toBeGreaterThanOrEqual(0);
      }
    }
    for (let i = 0; i < 20_000; i++) {
      const gross = Math.floor(Math.random() * 5_000_000);
      const bps = Math.floor(Math.random() * 9851);
      const r = splitSale(gross, bps);
      expect(r.commission + r.withholding + r.sellerPayable).toBe(gross);
      expect(r.sellerPayable).toBeGreaterThanOrEqual(0);
    }
  });
});
