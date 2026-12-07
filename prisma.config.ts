import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env itself; on Railway the variables come from the environment.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  // Not env(): it throws when unset, and `prisma generate` runs in Docker/CI builds without a DB.
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
