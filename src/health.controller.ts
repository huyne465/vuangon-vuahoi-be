import { Controller, Get } from '@nestjs/common';
import { ApiError } from './common/api-error.js';
import { PrismaService } from './prisma.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  /** Railway's deploy healthcheck: a 503 here keeps the previous deploy live. */
  @Get()
  async check() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'database unreachable');
    }
    return { status: 'ok', db: 'ok' };
  }
}
