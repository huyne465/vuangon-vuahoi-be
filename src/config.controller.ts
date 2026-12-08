import { Controller, Get } from '@nestjs/common';
import { loadConfig } from './config.js';
import { HOLD_MINUTES } from './reservations.js';

@Controller('config')
export class ConfigController {
  private readonly paymentsMode = loadConfig().paymentsMode;

  /** Public: tells the app whether bookings are paid online. */
  @Get()
  get() {
    return {
      paymentsMode: this.paymentsMode,
      holdMinutes: HOLD_MINUTES,
      /** What a buyer may pick when holding a bag. */
      paymentMethods: this.paymentsMode === 'sandbox' ? ['online', 'cash'] : ['cash'],
    };
  }
}
