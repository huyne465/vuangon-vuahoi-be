import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuthGuard, jwksProvider } from './auth.js';
import { ApiErrorFilter } from './common/api-error.js';
import { CatalogController } from './catalog.controller.js';
import { HealthController } from './health.controller.js';
import { MeController } from './me.controller.js';
import { PrismaService } from './prisma.service.js';
import { MyReservationsController, ReservationsController } from './reservations.controller.js';

@Module({
  controllers: [HealthController, CatalogController, MeController, ReservationsController, MyReservationsController],
  providers: [PrismaService, jwksProvider, AuthGuard, { provide: APP_FILTER, useClass: ApiErrorFilter }],
})
export class AppModule {}
