import { vnDate } from '../src/common/vn-time.js';
import { SEED_STORES, buildListings, seedImageFiles } from './seed-plan.js';

const templates = SEED_STORES.flatMap((s) => s.templates);

describe('SEED_STORES', () => {
  it('has at least 5 stores with unique slugs', () => {
    expect(SEED_STORES.length).toBeGreaterThanOrEqual(5);
    expect(new Set(SEED_STORES.map((s) => s.slug)).size).toBe(
      SEED_STORES.length,
    );
  });

  it('covers every bag category', () => {
    expect(new Set(SEED_STORES.map((s) => s.category))).toEqual(
      new Set(['bakery', 'dinner', 'vegetarian', 'cafe', 'convenience']),
    );
  });

  it('has at least 15 bag templates', () => {
    expect(templates.length).toBeGreaterThanOrEqual(15);
  });

  it('prices every template below its original price, in whole VND', () => {
    for (const t of templates) {
      expect(Number.isInteger(t.salePrice)).toBe(true);
      expect(t.salePrice).toBeGreaterThan(0);
      expect(t.salePrice).toBeLessThan(t.originalPrice);
    }
  });

  it('points every template at a bag image prefix in storage', () => {
    for (const t of templates) {
      expect(t.imagePath).toMatch(/^bags\/[a-z-]+-\d{2}$/);
    }
  });
});

describe('buildListings', () => {
  const listings = buildListings(SEED_STORES, '2026-12-07');

  it('creates one listing per template for today and tomorrow', () => {
    expect(listings).toHaveLength(templates.length * 2);
    expect(new Set(listings.map((l) => l.serviceDate))).toEqual(
      new Set(['2026-12-07', '2026-12-08']),
    );
  });

  it('places each pickup window on its service date in VN time, start before end', () => {
    for (const l of listings) {
      expect(vnDate(l.pickupStart)).toBe(l.serviceDate);
      expect(l.pickupEnd.getTime()).toBeGreaterThan(l.pickupStart.getTime());
    }
  });

  it('starts every listing with full stock', () => {
    for (const l of listings) {
      expect(l.quantityTotal).toBeGreaterThan(0);
      expect(l.quantityLeft).toBe(l.quantityTotal);
    }
  });
});

describe('seedImageFiles', () => {
  const files = seedImageFiles(SEED_STORES);
  const keys = new Map(files.map((f) => [f.key, f.local]));

  it('maps each bag image to its three sizes in the photo library', () => {
    expect(keys.get('bags/banh-01/lg.webp')).toBe('tui/banh/chi-tiet/banh-01.webp');
    expect(keys.get('bags/banh-01/md.webp')).toBe('tui/banh/danh-sach/banh-01.webp');
    expect(keys.get('bags/tien-loi-02/sm.webp')).toBe('tui/tien-loi/nho/tien-loi-02.webp');
  });

  it('maps store covers and per-category defaults', () => {
    expect(keys.get('stores/bia-quan-01/lg.webp')).toBe('bia-quan/chi-tiet/bia-quan-01.webp');
    expect(keys.get('defaults/vegetarian/md.webp')).toBe('mac-dinh/danh-sach/mac-dinh-mon-chay.webp');
    expect(keys.get('defaults/store/sm.webp')).toBe('mac-dinh/nho/mac-dinh-bia-quan.webp');
  });

  it('covers every image path the seed stores reference, with no duplicates', () => {
    const prefixes = [
      ...SEED_STORES.flatMap((s) => s.templates.map((t) => t.imagePath)),
      ...SEED_STORES.flatMap((s) => (s.coverPath ? [s.coverPath] : [])),
    ];
    for (const p of prefixes) {
      for (const size of ['lg', 'md', 'sm']) expect(keys.has(`${p}/${size}.webp`)).toBe(true);
    }
    expect(keys.size).toBe(files.length);
  });
});
