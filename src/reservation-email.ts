import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { loadConfig, type MailConfig } from './config.js';
import { PrismaService } from './prisma.service.js';

export interface ConfirmationData {
  name: string;
  bagName: string;
  storeName: string;
  address: string;
  pickupStart: Date;
  pickupEnd: Date;
  quantity: number;
  totalVnd: number;
  code: string;
  /** Default `cash` (pay at the counter). */
  paymentMethod?: 'online' | 'cash';
}

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Same key for the same ticket, so the provider drops a second send. */
  idempotencyKey: string;
}

/** Throws when the mail was not accepted. */
export interface MailProvider {
  send(mail: Mail): Promise<void>;
}

/** The provider, or null while RESEND_API_KEY / MAIL_FROM are not set (the job then does nothing). */
export const MAIL = Symbol('MAIL');

export class ResendMail implements MailProvider {
  constructor(private readonly cfg: MailConfig) {}

  async send(mail: Mail): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.cfg.from, to: [mail.to], subject: mail.subject, html: mail.html, text: mail.text }),
      signal: AbortSignal.timeout(10_000),
    });
    // Status only: the body can echo the address.
    if (!res.ok) throw new Error(`resend responded ${res.status}`);
  }
}

export const mailProvider = {
  provide: MAIL,
  useFactory: (): MailProvider | null => {
    const mail = loadConfig().mail;
    return mail ? new ResendMail(mail) : null;
  },
};

// ---- template ----

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');
const vn = (d: Date) => new Date(d.getTime() + VN_OFFSET_MS);
const hm = (d: Date) => `${pad(vn(d).getUTCHours())}:${pad(vn(d).getUTCMinutes())}`;
const dm = (d: Date) => `${pad(vn(d).getUTCDate())}/${pad(vn(d).getUTCMonth() + 1)}`;
const vnd = (n: number) => `${n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ`;
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderConfirmation(d: ConfirmationData): { subject: string; html: string; text: string } {
  const sameDay = dm(d.pickupStart) === dm(d.pickupEnd);
  const window = sameDay
    ? `${hm(d.pickupStart)}–${hm(d.pickupEnd)}, ${dm(d.pickupStart)}`
    : `${hm(d.pickupStart)}, ${dm(d.pickupStart)}–${hm(d.pickupEnd)}, ${dm(d.pickupEnd)}`;
  const code = `${d.code.slice(0, 4)} ${d.code.slice(4)}`;
  const how = 'Mở app Vừa Ngon Vừa Hời → Vé của tôi để lấy mã QR';
  const subject = `Đã giữ túi: ${d.bagName} lúc ${hm(d.pickupStart)}`;
  const total = vnd(d.totalVnd);
  const online = d.paymentMethod === 'online';
  const payLine = online ? 'Bạn đã thanh toán online, không cần trả thêm khi nhận.' : 'Bạn thanh toán trực tiếp tại cửa hàng khi nhận.';
  const payLabel = online ? 'Thanh toán' : 'Trả tiền mặt tại quầy';
  const payValue = online ? 'Đã thanh toán online' : total;
  const cancelLine = online ? 'Vé đã thanh toán online không thể hủy.' : 'Bạn có thể hủy vé trong app đến giờ bắt đầu nhận.';

  const row = (label: string, value: string) =>
    `<tr><td style="padding:6px 0;font-size:14px;line-height:1.5;color:#54625E;width:38%;vertical-align:top;">${label}</td><td style="padding:6px 0;font-size:15px;line-height:1.5;color:#182420;font-weight:600;vertical-align:top;">${esc(value)}</td></tr>`;
  const head = `font-family:'Bricolage Grotesque','Be Vietnam Pro',-apple-system,'Segoe UI',Roboto,Arial,sans-serif;`;

  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>Đã giữ túi</title>
</head>
<body style="margin:0;padding:0;background:#F7F8F7;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(d.bagName)} tại ${esc(d.storeName)}, nhận ${esc(window)}. Mã dự phòng: ${esc(code)}.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F7F8F7;">
  <tr>
    <td align="center" style="padding:32px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;font-family:'Be Vietnam Pro',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#182420;">
        <tr>
          <td style="background:#C3441B;border-radius:16px 16px 0 0;padding:20px 28px;${head}font-size:20px;line-height:1.2;font-weight:800;letter-spacing:-0.3px;color:#FFFFFF;">Vừa Ngon Vừa Hời</td>
        </tr>
        <tr>
          <td style="background:#FFFFFF;border:1px solid #E8E8E8;border-top:0;border-radius:0 0 16px 16px;padding:32px 28px;">
            <h1 style="margin:0 0 8px;${head}font-size:24px;line-height:1.3;font-weight:700;color:#182420;">Đã giữ túi cho bạn</h1>
            <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#54625E;">Chào ${esc(d.name)}, túi của bạn đã được giữ. ${payLine}</p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
              ${row('Túi', `${d.bagName} × ${d.quantity}`)}
              ${row('Cửa hàng', d.storeName)}
              ${row('Địa chỉ', d.address)}
              ${row('Giờ nhận', window)}
              ${row(payLabel, payValue)}
            </table>
            <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#54625E;">Mã dự phòng, đọc cho nhân viên nếu không quét được QR</p>
            <div style="background:#FFF0E6;border:1.5px dashed #E55A2B;border-radius:12px;padding:22px 16px;text-align:center;">
              <span style="display:inline-block;padding-left:8px;font-family:'SF Mono',Menlo,Consolas,'Courier New',monospace;font-size:32px;line-height:1;font-weight:700;letter-spacing:8px;color:#C3441B;">${esc(code)}</span>
            </div>
            <p style="margin:24px 0 0;font-size:15px;line-height:1.6;color:#182420;">${how}</p>
            <p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#54625E;">${cancelLine}</p>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 4px 0;font-size:13px;line-height:1.6;color:#54625E;">Bạn nhận email này vì đã giữ túi trên Vừa Ngon Vừa Hời.</td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

  const text = [
    `Chào ${d.name}, túi của bạn đã được giữ. ${payLine}`,
    '',
    `Túi: ${d.bagName} × ${d.quantity}`,
    `Cửa hàng: ${d.storeName}`,
    `Địa chỉ: ${d.address}`,
    `Giờ nhận: ${window}`,
    `${payLabel}: ${payValue}`,
    '',
    `Mã dự phòng: ${code}`,
    how,
    cancelLine,
  ].join('\n');

  return { subject, html, text };
}

export interface CancellationData {
  name: string;
  bagName: string;
  storeName: string;
  quantity: number;
  reason: string;
  note: string | null;
  /** The buyer paid online: the money goes back to the card. */
  refunded: boolean;
}

const CANCEL_REASON_TEXT: Record<string, string> = {
  sold_out: 'cửa hàng đã hết túi',
  closed: 'cửa hàng hôm nay đóng cửa',
  other: 'cửa hàng không thể thực hiện đơn này',
};

/** "The store cancelled your order": reason, optional note, and what happens to the money. */
export function renderCancellation(d: CancellationData): { subject: string; html: string; text: string } {
  const why = CANCEL_REASON_TEXT[d.reason] ?? CANCEL_REASON_TEXT.other!;
  const refund = d.refunded
    ? 'Bạn đã thanh toán online nên khoản tiền sẽ được hoàn lại về phương thức thanh toán ban đầu, thường trong vài ngày làm việc.'
    : 'Bạn chưa thanh toán nên không mất khoản nào.';
  const lines = [
    `Chào ${d.name}, rất tiếc, ${d.storeName} đã hủy đơn ${d.bagName} × ${d.quantity} của bạn vì ${why}.`,
    ...(d.note ? [`Lời nhắn từ cửa hàng: ${d.note}`] : []),
    refund,
    'Xin lỗi bạn vì sự bất tiện này.',
  ];
  const subject = `Cửa hàng đã hủy đơn: ${d.bagName}`;
  const html = `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Đã hủy đơn</title></head>
<body style="margin:0;padding:24px 16px;background:#F7F8F7;font-family:'Be Vietnam Pro',-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#182420;">
<div style="max-width:480px;margin:0 auto;background:#FFFFFF;border:1px solid #E8E8E8;border-radius:16px;padding:28px;">
<h1 style="margin:0 0 12px;font-size:22px;color:#C3441B;">Cửa hàng đã hủy đơn</h1>
${lines.map((l) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;">${esc(l)}</p>`).join('')}
</div></body></html>`;
  return { subject, html, text: lines.join('\n\n') };
}

// ---- outbox job ----

const BATCH = 20;
export const MAX_EMAIL_ATTEMPTS = 5;

@Injectable()
export class ReservationEmailJob implements OnModuleInit {
  private readonly log = new Logger(ReservationEmailJob.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MAIL) private readonly mail: MailProvider | null,
  ) {}

  onModuleInit() {
    if (!this.mail) this.log.warn('RESEND_API_KEY or MAIL_FROM is not set: booking confirmation emails are off');
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async tick() {
    if (this.running) return; // a slow run is not overlapped by this instance
    this.running = true;
    try {
      const { sent, failed } = await this.runBatch();
      if (sent || failed) this.log.log(`confirmation emails: ${sent} sent, ${failed} failed`);
    } catch (e) {
      this.log.error(`confirmation email run failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Sends up to `limit` waiting confirmations, then up to `limit` store-cancellation notices. */
  async runBatch(limit = BATCH): Promise<{ sent: number; failed: number }> {
    const a = await this.drain('confirm', limit);
    const b = await this.drain('cancel', limit);
    return { sent: a.sent + b.sent, failed: a.failed + b.failed };
  }

  /** One row (and one transaction) at a time. */
  private async drain(kind: 'confirm' | 'cancel', limit: number): Promise<{ sent: number; failed: number }> {
    const out = { sent: 0, failed: 0 };
    if (!this.mail) return out;
    const mail = this.mail;
    const handled: string[] = [];
    for (let i = 0; i < limit; i++) {
      const id = await this.prisma.$transaction(
        async (tx) => {
          // SKIP LOCKED: a concurrent run takes other rows; the lock is held until this send is recorded.
          const [row] =
            kind === 'confirm'
              ? await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM reservations
            WHERE status = 'reserved' AND confirmation_email_sent_at IS NULL AND email IS NOT NULL
              AND email_attempts < ${MAX_EMAIL_ATTEMPTS} AND id <> ALL(${handled}::uuid[])
              -- Too late to be useful once pickup is over (e.g. mail switched on after a backlog built up).
              AND EXISTS (SELECT 1 FROM bag_listings l WHERE l.id = reservations.listing_id AND l.pickup_end > now())
            ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`
              : await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM reservations
            WHERE cancelled_by = 'store' AND cancel_email_sent_at IS NULL AND email IS NOT NULL
              AND cancel_email_attempts < ${MAX_EMAIL_ATTEMPTS} AND id <> ALL(${handled}::uuid[])
            ORDER BY cancelled_at LIMIT 1 FOR UPDATE SKIP LOCKED`;
          if (!row) return null;
          const r = await tx.reservation.findUniqueOrThrow({
            where: { id: row.id },
            include: { listing: { include: { template: { include: { store: true } } } } },
          });
          const profile = await tx.profile.findUnique({ where: { id: r.userId } });
          const name = profile?.fullName ?? '';
          let rendered: { subject: string; html: string; text: string };
          if (kind === 'confirm') {
            rendered = renderConfirmation({
              name,
              bagName: r.listing.template.name,
              storeName: r.listing.template.store.name,
              address: [r.listing.template.store.address, r.listing.template.store.district].filter(Boolean).join(', '),
              pickupStart: r.listing.pickupStart,
              pickupEnd: r.listing.pickupEnd,
              quantity: r.quantity,
              totalVnd: r.unitPrice * r.quantity,
              code: r.code,
              paymentMethod: r.paymentMethod as 'online' | 'cash',
            });
          } else {
            const paid = await tx.payment.findFirst({ where: { reservationId: r.id, status: { in: ['refund_due', 'refunded'] } } });
            rendered = renderCancellation({
              name,
              bagName: r.listing.template.name,
              storeName: r.listing.template.store.name,
              quantity: r.quantity,
              reason: r.cancelReason ?? 'other',
              note: r.cancelNote,
              refunded: !!paid,
            });
          }
          try {
            await mail.send({
              to: r.email!,
              ...rendered,
              idempotencyKey: `reservation-${kind === 'confirm' ? 'confirmation' : 'cancellation'}/${r.id}`,
            });
            await tx.reservation.update({
              where: { id: r.id },
              data: kind === 'confirm' ? { confirmationEmailSentAt: new Date() } : { cancelEmailSentAt: new Date() },
            });
            out.sent++;
          } catch (e) {
            await tx.reservation.update({
              where: { id: r.id },
              data: kind === 'confirm' ? { emailAttempts: { increment: 1 } } : { cancelEmailAttempts: { increment: 1 } },
            });
            out.failed++;
            this.log.warn(`${kind} email for reservation ${r.id} failed: ${(e as Error).message}`);
          }
          return r.id;
        },
        { timeout: 15_000, maxWait: 5_000 },
      );
      if (!id) break;
      handled.push(id);
    }
    return out;
  }
}
