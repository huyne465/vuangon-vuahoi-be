import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Logger,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from './auth.js';
import { ApiError } from './common/api-error.js';
import { loadConfig } from './config.js';
import { Prisma, type BagTemplate } from './generated/prisma/client.js';
import { isJpegOrPng, MEDIA_STORAGE, newPhotoPrefix, renderPhoto, type MediaStorage } from './media-storage.js';
import { PrismaService } from './prisma.service.js';
import { OwnerOnly, StoreAccessGuard } from './store-access.js';
import { parseTemplate } from './templates.js';

/** Photos up to 5 MB; Multer answers 413 above that, before anything is decoded. */
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

/** The part of an uploaded file this controller reads (Multer keeps it in memory). */
interface UploadedPhoto {
  buffer: Buffer;
  size: number;
}

/**
 * Bag templates of one store: what the store sells, with prices and a photo. Members read them; only owners change
 * them. Archiving hides a template from new schedules but leaves its listings and tickets as they are.
 */
@ApiTags('store')
@Controller('store/:storeId/templates')
@UseGuards(AuthGuard, StoreAccessGuard)
@ApiBearerAuth()
export class TemplatesController {
  private readonly log = new Logger(TemplatesController.name);
  private readonly mediaUrl = loadConfig().mediaUrl;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MEDIA_STORAGE) private readonly storage: MediaStorage | null,
  ) {}

  @Get()
  async list(@Param('storeId') storeId: string) {
    const store = await this.prisma.store.findUniqueOrThrow({ where: { id: storeId }, select: { category: true } });
    const rows = await this.prisma.bagTemplate.findMany({ where: { storeId }, orderBy: [{ archived: 'asc' }, { name: 'asc' }] });
    return { items: rows.map((t) => this.dto(t, store.category)) };
  }

  @Post()
  @OwnerOnly()
  async create(@Param('storeId') storeId: string, @Body() body: unknown) {
    const data = parseTemplate(body);
    const created = await this.unique(() => this.prisma.bagTemplate.create({ data: { storeId, ...data } }));
    return this.dto(created, await this.category(storeId));
  }

  @Patch(':templateId')
  @OwnerOnly()
  async update(@Param('storeId') storeId: string, @Param('templateId', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const current = await this.find(storeId, id);
    const data = parseTemplate(body, current);
    const updated = await this.unique(() => this.prisma.bagTemplate.update({ where: { id }, data }));
    return this.dto(updated, await this.category(storeId));
  }

  @Post(':templateId/archive')
  @HttpCode(200)
  @OwnerOnly()
  archive(@Param('storeId') storeId: string, @Param('templateId', ParseUUIDPipe) id: string) {
    return this.setArchived(storeId, id, true);
  }

  @Post(':templateId/unarchive')
  @HttpCode(200)
  @OwnerOnly()
  unarchive(@Param('storeId') storeId: string, @Param('templateId', ParseUUIDPipe) id: string) {
    return this.setArchived(storeId, id, false);
  }

  /**
   * Replaces the photo: a real JPEG or PNG (by its bytes, not the declared type), up to 5 MB, turned into the
   * catalog's three 4:3 WebP sizes under a fresh path (so no cache serves the old one), then linked to the template.
   */
  @Put(':templateId/photo')
  @OwnerOnly()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { photo: { type: 'string', format: 'binary' } } } })
  @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: MAX_PHOTO_BYTES, files: 1 } }))
  async photo(
    @Param('storeId') storeId: string,
    @Param('templateId', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedPhoto | undefined,
  ) {
    await this.find(storeId, id);
    if (!this.storage) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'photo storage is not configured');
    if (!file?.buffer?.length) throw new ApiError(400, 'BAD_REQUEST', 'send the photo as multipart field "photo"');
    if (!isJpegOrPng(file.buffer)) throw new ApiError(415, 'UNSUPPORTED_IMAGE_TYPE', 'the photo must be a JPEG or PNG');
    const sizes = await renderPhoto(file.buffer);
    const prefix = newPhotoPrefix(id);
    try {
      for (const [size, bytes] of Object.entries(sizes)) await this.storage.put(`${prefix}/${size}.webp`, bytes);
    } catch (e) {
      this.log.error(`photo upload for template ${id} failed: ${(e as Error).message}`);
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'could not store the photo, try again');
    }
    const updated = await this.prisma.bagTemplate.update({ where: { id }, data: { imagePath: prefix } });
    return this.dto(updated, await this.category(storeId));
  }

  private async setArchived(storeId: string, id: string, archived: boolean) {
    await this.find(storeId, id);
    const updated = await this.prisma.bagTemplate.update({ where: { id }, data: { archived } });
    return this.dto(updated, await this.category(storeId));
  }

  /** This store's template, or 404 (another store's id is simply not found). */
  private async find(storeId: string, id: string) {
    const t = await this.prisma.bagTemplate.findFirst({ where: { id, storeId } });
    if (!t) throw new ApiError(404, 'NOT_FOUND', 'no such bag template in this store');
    return t;
  }

  private async category(storeId: string) {
    return (await this.prisma.store.findUniqueOrThrow({ where: { id: storeId }, select: { category: true } })).category;
  }

  private async unique<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ApiError(409, 'TEMPLATE_NAME_CONFLICT', 'this store already has a bag with that name');
      throw e;
    }
  }

  /** Same image URLs as the catalog: the template's photo, or its store category's default. */
  private dto(t: BagTemplate, category: string) {
    const prefix = `${this.mediaUrl}/${t.imagePath ?? `defaults/${category}`}`;
    return {
      id: t.id,
      name: t.name,
      description: t.description,
      allergens: t.allergens,
      originalPrice: t.originalPrice,
      salePrice: t.salePrice,
      archived: t.archived,
      hasPhoto: t.imagePath !== null,
      image: { sm: `${prefix}/sm.webp`, md: `${prefix}/md.webp`, lg: `${prefix}/lg.webp` },
    };
  }
}
