import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';
import { loadConfig } from './config.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor() {
    // pg waits forever for a connection by default; cap it so /health answers while the DB is down.
    // ponytail: pg default pool (10) per instance; Supabase session pooler caps clients, revisit when scaling out.
    super({
      adapter: new PrismaPg({
        connectionString: loadConfig().databaseUrl,
        connectionTimeoutMillis: 5000,
      }),
    });
  }

  onModuleDestroy() {
    return this.$disconnect();
  }
}
