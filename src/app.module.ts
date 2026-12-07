import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ApiErrorFilter } from './common/api-error.js';
import { HealthController } from './health.controller.js';
import { PrismaService } from './prisma.service.js';

@Module({
  controllers: [HealthController],
  providers: [PrismaService, { provide: APP_FILTER, useClass: ApiErrorFilter }],
})
export class AppModule {}
