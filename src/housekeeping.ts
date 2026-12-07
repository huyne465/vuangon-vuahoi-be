import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { bookSale } from './ledger.js';
import { PrismaService } from './prisma.service.js';

/** Pickup is over this long ago and the ticket was never collected. */
export const NO_SHOW_GRACE_MINUTES = 30;

@Injectable()
export class HousekeepingJob {
  private readonly log = new Logger(HousekeepingJob.name);
  private running = false;
  private holdRunning = false;

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const { noShows, closed } = await this.runBatch();
      if (noShows || closed) this.log.log(`housekeeping: ${noShows} no-show tickets, ${closed} listings closed`);
    } catch (e) {
      this.log.error(`housekeeping run failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Every minute: unpaid holds past `hold_expires_at` go back on sale. */
  @Cron(CronExpression.EVERY_MINUTE)
  async holdTick() {
    if (this.holdRunning) return;
    this.holdRunning = true;
    try {
      const n = await this.expireHolds();
      if (n) this.log.log(`housekeeping: ${n} unpaid holds expired`);
    } catch (e) {
      this.log.error(`hold expiry failed: ${(e as Error).message}`);
    } finally {
      this.holdRunning = false;
    }
  }

  /**
   * One transaction. The conditional UPDATE decides which run owns each hold (a concurrent run waits on the row
   * locks, then matches nothing), so the bags are restocked exactly once. Database clock.
   */
  async expireHolds(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ listing_id: string; quantity: number }[]>`
        UPDATE reservations SET status = 'expired'
        WHERE status = 'pending_payment' AND hold_expires_at < now()
        RETURNING listing_id, quantity`;
      const bags = new Map<string, number>();
      for (const r of rows) bags.set(r.listing_id, (bags.get(r.listing_id) ?? 0) + r.quantity);
      // Sorted so two transactions never lock listings in opposite orders.
      for (const [id, qty] of [...bags].sort(([a], [b]) => (a < b ? -1 : 1)))
        await tx.$executeRaw`UPDATE bag_listings SET quantity_left = quantity_left + ${qty}::int, updated_at = now() WHERE id = ${id}::uuid`;
      return rows.length;
    });
  }

  /**
   * Two idempotent conditional UPDATEs (safe if instances overlap). Bags of no-shows are not restocked: the day is over.
   * Uses the database clock, and the Vietnam date computed in SQL, so app and DB never disagree.
   */
  async runBatch(): Promise<{ noShows: number; closed: number }> {
    // A no-show who paid online is not refunded: the sale is booked as if picked up.
    const noShows = await this.prisma.$transaction(async (tx) => {
      const flipped = await tx.$queryRaw<{ id: string }[]>`
        UPDATE reservations r SET status = 'no_show'
        FROM bag_listings l
        WHERE l.id = r.listing_id AND r.status = 'reserved'
          AND l.pickup_end + make_interval(mins => ${NO_SHOW_GRACE_MINUTES}::int) < now()
        RETURNING r.id`;
      for (const { id } of flipped) await bookSale(tx, id);
      return flipped.length;
    });
    const closed = await this.prisma.$executeRaw`
      UPDATE bag_listings SET status = 'closed', updated_at = now()
      WHERE status IN ('open', 'paused') AND service_date < (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
    return { noShows, closed };
  }
}
