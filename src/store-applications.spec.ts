import { ApiError } from './common/api-error.js';
import { isAcceptedPhoto, parseApplication, parseRejectNote, storeSlug } from './store-applications.js';

const valid = { name: 'Tiệm Bánh Đà Lạt', category: 'bakery', address: '12 Lê Lợi, Q1', phone: '0912 345 678', taxCode: '0312345678' };
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ApiError ? e.code : 'other';
  }
  return null;
};

describe('parseApplication', () => {
  it('trims, normalises the phone and nulls empty optionals', () => {
    expect(parseApplication({ ...valid, district: '', description: ' ngon ' })).toMatchObject({ phone: '0912345678', district: null, description: 'ngon' });
  });
  it.each([
    ['name', { name: 'a' }],
    ['category', { category: 'pizza' }],
    ['address', { address: 'abc' }],
    ['phone', { phone: '12345' }],
    ['taxCode', { taxCode: '123' }],
    ['district', { district: 'x'.repeat(61) }],
    ['description', { description: 'x'.repeat(1001) }],
  ])('rejects a bad %s', (_f, patch) => {
    expect(code(() => parseApplication({ ...valid, ...patch }))).toBe('BAD_REQUEST');
  });
});

describe('parseRejectNote', () => {
  it('needs 1-500 characters', () => {
    expect(parseRejectNote({ note: ' thiếu ảnh ' })).toBe('thiếu ảnh');
    expect(code(() => parseRejectNote({}))).toBe('BAD_REQUEST');
    expect(code(() => parseRejectNote({ note: 'x'.repeat(501) }))).toBe('BAD_REQUEST');
  });
});

describe('storeSlug', () => {
  it('drops diacritics and ends with 4 random chars, matching the admin slug rule', () => {
    expect(storeSlug('Tiệm Bánh Đà Lạt!')).toMatch(/^tiem-banh-da-lat-[a-z0-9]{4}$/);
    expect(storeSlug('!!!')).toMatch(/^quan-[a-z0-9]{4}$/);
    const long = storeSlug('a'.repeat(100));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });
});

describe('isAcceptedPhoto', () => {
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
  it('accepts WebP and what the other check accepts', () => {
    expect(isAcceptedPhoto(webp, () => false)).toBe(true);
    expect(isAcceptedPhoto(Buffer.from('nope nope nope nope'), () => false)).toBe(false);
    expect(isAcceptedPhoto(Buffer.from('x'), () => true)).toBe(true);
  });
});
