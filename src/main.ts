import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { setup } from './setup.js';

async function bootstrap() {
  // Local dev only: the Docker image has no .env, Railway passes variables directly.
  if (existsSync('.env')) process.loadEnvFile('.env');
  const { port } = loadConfig();
  const app = setup(await NestFactory.create(AppModule));
  await app.listen(port);
}
await bootstrap();
