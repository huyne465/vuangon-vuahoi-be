import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from './prisma.service.js';

/** Pickup is over this long ago and the ticket was never collected. */
export const NO_SHOW_GRACE_MINUTES = 30;

@Injectable()
export class HousekeepingJob {
  private readonly log = new Logger(HousekeepingJob.name);
  private running = false;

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

  /**
   * Two idempotent conditional UPDATEs (safe if instances overlap). Bags of no-shows are not restocked: the day is over.
   * Uses the database clock, and the Vietnam date computed in SQL, so app and DB never disagree.
   */
  async runBatch(): Promise<{ noShows: number; closed: number }> {
    const noShows = await this.prisma.$executeRaw`
      UPDATE reservations r SET status = 'no_show'
      FROM bag_listings l
      WHERE l.id = r.listing_id AND r.status = 'reserved'
        AND l.pickup_end + make_interval(mins => ${NO_SHOW_GRACE_MINUTES}::int) < now()`;
    const closed = await this.prisma.$executeRaw`
      UPDATE bag_listings SET status = 'closed', updated_at = now()
      WHERE status IN ('open', 'paused') AND service_date < (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
    return { noShows, closed };
  }
}
