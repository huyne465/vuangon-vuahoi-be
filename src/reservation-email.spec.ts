import { renderConfirmation, type ConfirmationData } from './reservation-email.js';

const base: ConfirmationData = {
  name: 'Lan',
  bagName: 'Túi bánh mì',
  storeName: 'Tiệm A',
  address: '12 Lê Lợi, Quận 1',
  pickupStart: new Date('2026-12-08T12:00:00Z'), // 19:00 VN
  pickupEnd: new Date('2026-12-08T14:00:00Z'), // 21:00 VN
  quantity: 2,
  totalVnd: 58000,
  code: '7K3M9QXP',
};

describe('renderConfirmation', () => {
  it('renders every field in Vietnam time', () => {
    const { subject, html, text } = renderConfirmation(base);
    expect(subject).toBe('Đã giữ túi: Túi bánh mì lúc 19:00');
    for (const body of [html, text]) {
      for (const s of ['Lan', 'Túi bánh mì', 'Tiệm A', '12 Lê Lợi, Quận 1', '19:00–21:00, 08/12', '58.000đ', '7K3M 9QXP', 'Vé của tôi'])
        expect(body).toContain(s);
    }
    expect(text).toContain('Trả tiền mặt tại quầy: 58.000đ');
    expect(text).toContain('hủy vé trong app');
    expect(html).not.toContain('href');
    expect(html).toContain('color-scheme');
  });

  it('says already paid for an online ticket', () => {
    const { html, text } = renderConfirmation({ ...base, paymentMethod: 'online' });
    for (const body of [html, text]) expect(body).toContain('Đã thanh toán online');
    expect(text).not.toContain('Trả tiền mặt');
    expect(text).toContain('không thể hủy');
  });

  it('shows both dates when pickup crosses VN midnight', () => {
    const { text } = renderConfirmation({
      ...base,
      pickupStart: new Date('2026-12-08T16:30:00Z'), // 23:30 08/12
      pickupEnd: new Date('2026-12-08T18:00:00Z'), // 01:00 09/12
    });
    expect(text).toContain('23:30, 08/12–01:00, 09/12');
  });

  it('puts the VN date, not the UTC date, on a pickup after 17:00 UTC', () => {
    const { text } = renderConfirmation({ ...base, pickupStart: new Date('2026-12-31T17:30:00Z'), pickupEnd: new Date('2027-01-01T00:00:00Z') });
    expect(text).toContain('00:30–07:00, 01/01');
  });

  it('formats totals with dots', () => {
    expect(renderConfirmation({ ...base, totalVnd: 1250000 }).text).toContain('1.250.000đ');
    expect(renderConfirmation({ ...base, totalVnd: 900 }).text).toContain('900đ');
  });

  it('escapes dynamic values in the HTML', () => {
    const { html } = renderConfirmation({ ...base, name: '<b>x</b>', bagName: 'A&B "q"', storeName: '<script>1</script>', address: "O'Neil <i>" });
    expect(html).not.toMatch(/<b>x|<script|<i>/);
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('A&amp;B &quot;q&quot;');
    expect(html).toContain('O&#39;Neil');
  });
});
