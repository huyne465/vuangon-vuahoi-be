import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import { ApiError } from './common/api-error.js';
import { vnDate } from './common/vn-time.js';
import { loadConfig } from './config.js';
import { Category } from './generated/prisma/enums.js';
import { PrismaService } from './prisma.service.js';
import { filterBags, isBookable, parseBagQuery, toBagDto } from './catalog.js';

const withStore = { template: { include: { store: true } } } as const;

@Controller('catalog')
export class CatalogController {
  private readonly mediaUrl = loadConfig().mediaUrl;

  constructor(private readonly prisma: PrismaService) {}

  /** Today's bags (VN calendar day) that can still be booked. */
  @Get('bags')
  @ApiQuery({ name: 'category', required: false, enum: Object.values(Category) })
  @ApiQuery({ name: 'sort', required: false, enum: ['price_asc', 'price_desc'], description: 'Default: soonest pickup' })
  @ApiQuery({ name: 'q', required: false, description: 'Bag, store or district; accents optional' })
  async bags(@Query() raw: Record<string, unknown>) {
    const query = parseBagQuery(raw);
    const now = new Date();
    const date = vnDate(now);
    const rows = await this.prisma.bagListing.findMany({
      where: {
        serviceDate: new Date(`${date}T00:00:00Z`),
        template: { archived: false, store: { status: 'ACTIVE' } },
      },
      include: withStore,
    });
    const bookable = rows.filter((r) => isBookable(r, now)).map((r) => toBagDto(r, this.mediaUrl));
    return { date, items: filterBags(bookable, query) };
  }

  @Get('bags/:id')
  async bag(@Param('id', ParseUUIDPipe) id: string) {
    const row = await this.prisma.bagListing.findFirst({
      where: { id, template: { store: { status: 'ACTIVE' } } },
      include: withStore,
    });
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'bag not found');
    return { ...toBagDto(row, this.mediaUrl), available: isBookable(row, new Date()) };
  }
}
