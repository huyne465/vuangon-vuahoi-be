import { Controller, Get, Param, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { AuthGuard } from './auth.js';
import { ApiError } from './common/api-error.js';
import { PrismaService } from './prisma.service.js';
import { StoreAccessGuard, type StoreRequest } from './store-access.js';

@Controller('store/:storeId')
@UseGuards(AuthGuard, StoreAccessGuard)
@ApiBearerAuth()
export class StoreController {
  constructor(private readonly prisma: PrismaService) {}

  /** The store card for its members, with the caller's role. */
  @Get()
  async one(@Param('storeId') storeId: string, @Req() req: StoreRequest) {
    const s = await this.prisma.store.findUnique({ where: { id: storeId } });
    if (!s) throw new ApiError(404, 'NOT_FOUND', 'store not found');
    return {
      id: s.id,
      slug: s.slug,
      name: s.name,
      address: s.address,
      district: s.district,
      status: s.status,
      role: req.storeRole,
    };
  }
}
