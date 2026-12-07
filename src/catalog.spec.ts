import { filterBags, isBookable, parseBagQuery, type BagDto } from './catalog.js';

const at = (iso: string) => new Date(iso);

describe('isBookable', () => {
  const listing = {
    status: 'open' as const,
    quantityLeft: 3,
    pickupStart: at('2026-12-07T12:00:00Z'), // 19:00 VN
  };

  it('stays open until 15 minutes before pickup starts', () => {
    expect(isBookable(listing, at('2026-12-07T11:44:59Z'))).toBe(true);
    expect(isBookable(listing, at('2026-12-07T11:45:00Z'))).toBe(false);
  });

  it('closes when sold out, paused or closed', () => {
    const now = at('2026-12-07T05:00:00Z');
    expect(isBookable({ ...listing, quantityLeft: 0 }, now)).toBe(false);
    expect(isBookable({ ...listing, status: 'paused' }, now)).toBe(false);
    expect(isBookable({ ...listing, status: 'closed' }, now)).toBe(false);
  });
});

const bag = (name: string, storeName: string, salePrice: number, pickupStart: string): BagDto =>
  ({
    id: name,
    name,
    category: 'bakery',
    salePrice,
    pickupStart,
    store: { name: storeName, district: 'Quận 1' },
  }) as BagDto;

describe('filterBags', () => {
  const bags = [
    bag('Túi bánh mì cuối ngày', 'Lò Bánh Mây Chiều', 29000, '2026-12-07T12:00:00.000Z'),
    bag('Đậu hũ hành lá', 'Bếp Chay Lá Sen Xanh', 25000, '2026-12-07T11:30:00.000Z'),
    bag('Combo latte đá', 'Cà Phê Gác Mây', 35000, '2026-12-07T10:00:00.000Z'),
  ];

  it('lists the soonest pickup first by default', () => {
    expect(filterBags(bags, {}).map((b) => b.salePrice)).toEqual([35000, 25000, 29000]);
  });

  it('sorts by price both ways', () => {
    expect(filterBags(bags, { sort: 'price_asc' }).map((b) => b.salePrice)).toEqual([25000, 29000, 35000]);
    expect(filterBags(bags, { sort: 'price_desc' }).map((b) => b.salePrice)).toEqual([35000, 29000, 25000]);
  });

  it('matches a search typed without Vietnamese accents', () => {
    expect(filterBags(bags, { q: 'banh mi' }).map((b) => b.name)).toEqual(['Túi bánh mì cuối ngày']);
    expect(filterBags(bags, { q: 'dau hu' }).map((b) => b.name)).toEqual(['Đậu hũ hành lá']);
  });

  it('matches the store name too', () => {
    expect(filterBags(bags, { q: 'gác mây' }).map((b) => b.name)).toEqual(['Combo latte đá']);
  });
});

describe('parseBagQuery', () => {
  it('accepts known categories and sorts, trims the search', () => {
    expect(parseBagQuery({ category: 'cafe', sort: 'price_asc', q: '  latte ' })).toEqual({
      category: 'cafe',
      sort: 'price_asc',
      q: 'latte',
    });
    expect(parseBagQuery({})).toEqual({});
  });

  it('rejects unknown values with BAD_REQUEST', () => {
    expect(() => parseBagQuery({ category: 'pizza' })).toThrow('category');
    expect(() => parseBagQuery({ sort: 'random' })).toThrow('sort');
    expect(() => parseBagQuery({ q: 'x'.repeat(101) })).toThrow('q');
  });
});
