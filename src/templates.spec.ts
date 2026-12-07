import { parseTemplate } from './templates.js';

describe('parseTemplate', () => {
  it('trims text, turns blanks into null, keeps whole-VND prices', () => {
    expect(parseTemplate({ name: ' Túi chay ', description: '  ', allergens: ' đậu phộng ', originalPrice: 70000, salePrice: 29000 })).toEqual({
      name: 'Túi chay',
      description: null,
      allergens: 'đậu phộng',
      originalPrice: 70000,
      salePrice: 29000,
    });
  });

  it('on PATCH keeps what is not sent and checks the price rule on the result', () => {
    const existing = { name: 'Túi', description: 'x', allergens: null, originalPrice: 50000, salePrice: 20000 };
    expect(parseTemplate({ salePrice: 25000 }, existing)).toEqual({ ...existing, salePrice: 25000 });
    expect(() => parseTemplate({ salePrice: 60000 }, existing)).toThrow(/salePrice must not be above/);
    expect(() => parseTemplate({ name: '' }, existing)).toThrow(/name is required/);
  });
});
