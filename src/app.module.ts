import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { AdminController, AdminGuard } from './admin.controller.js';
import { SettlementsController } from './settlements.controller.js';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthGuard, jwksProvider } from './auth.js';
import { authAdminProvider } from './auth-admin.js';
import { ApiErrorFilter } from './common/api-error.js';
import { CatalogController } from './catalog.controller.js';
import { ConfigController } from './config.controller.js';
import { HealthController } from './health.controller.js';
import { MeController } from './me.controller.js';
import { PaymentsController } from './payments.controller.js';
import { PayoutsController } from './payouts.controller.js';
import { paymentGatewayProvider, RefundJob } from './refunds.js';
import { PickupsController, PickupThrottlerGuard } from './pickups.js';
import { PrismaService } from './prisma.service.js';
import { mailProvider, ReservationEmailJob } from './reservation-email.js';
import { HousekeepingJob } from './housekeeping.js';
import { MyReservationsController, ReservationsController } from './reservations.controller.js';
import { StoreAccessGuard } from './store-access.js';
import { StoreController } from './store.controller.js';
import { TemplatesController } from './templates.controller.js';
import { ListingsController } from './listings.controller.js';
import { issueStorageProvider } from './issues.js';
import { IssuesController, AdminIssuesController } from './issues.controller.js';
import { applicationStorageProvider } from './store-applications.js';
import { AdminStoreApplicationsController, StoreApplicationsController } from './store-applications.controller.js';
import { mediaStorageProvider } from './media-storage.js';

@Module({
  imports: [ScheduleModule.forRoot(), ThrottlerModule.forRoot([{ ttl: 60_000, limit: 30 }])],
  controllers: [
    HealthController,
    ConfigController,
    CatalogController,
    MeController,
    ReservationsController,
    MyReservationsController,
    IssuesController,
    AdminIssuesController,
    StoreApplicationsController,
    AdminStoreApplicationsController,
    StoreController,
    TemplatesController,
    ListingsController,
    AdminController,
    SettlementsController,
    PickupsController,
    PaymentsController,
    PayoutsController,
  ],
  providers: [
    PrismaService,
    jwksProvider,
    authAdminProvider,
    AuthGuard,
    StoreAccessGuard,
    mediaStorageProvider,
    issueStorageProvider,
    applicationStorageProvider,
    AdminGuard,
    PickupThrottlerGuard,
    mailProvider,
    paymentGatewayProvider,
    RefundJob,
    ReservationEmailJob,
    HousekeepingJob,
    { provide: APP_FILTER, useClass: ApiErrorFilter },
  ],
})
export class AppModule {}
