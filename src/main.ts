import { existsSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { setup } from './setup.js';

async function bootstrap() {
  // Local dev only: the Docker image has no .env, Railway passes variables directly.
  if (existsSync('.env')) process.loadEnvFile('.env');
  const { port, paymentsMode, corsOrigins } = loadConfig();
  if (paymentsMode === 'off')
    new Logger('Bootstrap').warn('PAYMENTS_MODE=off: bookings are not paid online and buyers can cancel freely. Dev/test only, never production.');
  const app = setup(await NestFactory.create(AppModule));
  app.enableCors({ origin: corsOrigins, allowedHeaders: ['Authorization', 'Content-Type'], methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], credentials: false });
  await app.listen(port);
}
await bootstrap();
