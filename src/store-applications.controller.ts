import { randomBytes, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AdminGuard } from './admin.controller.js';
import { bps, coord, decodeCursor, encodeCursor, MAX_PAGE } from './admin.js';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { ApiError } from './common/api-error.js';
import { Prisma, type StoreApplication } from './generated/prisma/client.js';
import { isJpegOrPng, MEDIA_STORAGE, renderPhoto, type MediaStorage } from './media-storage.js';
import { renderIssuePhoto } from './issues.js';
import { PrismaService } from './prisma.service.js';
import {
  APPLICATION_STORAGE,
  isAcceptedPhoto,
  MAX_APPLICATION_PHOTOS,
  parseApplication,
  parseRejectNote,
  STATUSES,
  storeSlug,
  type ApplicationStorage,
} from './store-applications.js';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const PAGE = 50;

type Photo = { buffer: Buffer };

async function toDto(a: StoreApplication, storage: ApplicationStorage | null) {
  return {
    id: a.id,
    status: a.status,
    name: a.name,
    category: a.category,
    address: a.address,
    district: a.district,
    phone: a.phone,
    description: a.description,
    taxCode: a.taxCode,
    photoUrls: storage ? (await Promise.all(a.photoPaths.map((p) => storage.signedUrl(p).catch(() => null)))).filter((u): u is string => !!u) : [],
    adminNote: a.adminNote,
    storeId: a.storeId,
    createdAt: a.createdAt.toISOString(),
    reviewedAt: a.reviewedAt?.toISOString() ?? null,
  };
}

/** A shop owner applies to sell; an admin approves it into a Store. */
@ApiTags('store-applications')
@Controller('me/store-applications')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class StoreApplicationsController {
  private readonly log = new Logger(StoreApplicationsController.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APPLICATION_STORAGE) private readonly storage: ApplicationStorage | null,
  ) {}

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['name', 'category', 'address', 'phone', 'taxCode', 'photos'],
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 100 },
        category: { type: 'string', enum: ['bakery', 'dinner', 'vegetarian', 'cafe', 'convenience'] },
        address: { type: 'string', minLength: 5, maxLength: 200 },
        district: { type: 'string', maxLength: 60 },
        phone: { type: 'string', description: 'Vietnamese number, 9-11 digits' },
        description: { type: 'string', maxLength: 1000 },
        taxCode: { type: 'string', minLength: 5, maxLength: 30, description: 'Business licence or tax code' },
        photos: { type: 'array', minItems: 1, maxItems: MAX_APPLICATION_PHOTOS, items: { type: 'string', format: 'binary' }, description: 'JPEG, PNG or WebP, up to 5 MB each' },
      },
    },
  })
  @UseInterceptors(FilesInterceptor('photos', MAX_APPLICATION_PHOTOS, { limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_APPLICATION_PHOTOS } }))
  async submit(@CurrentUser() user: AuthUser, @Body() body: unknown, @UploadedFiles() files: Photo[] | undefined) {
    const input = parseApplication(body);
    if (!files?.length) throw new ApiError(400, 'BAD_PHOTO', 'send 1-3 photos as multipart field "photos"');
    if (!files.every((f) => f.buffer?.length && isAcceptedPhoto(f.buffer, isJpegOrPng))) throw new ApiError(400, 'BAD_PHOTO', 'photos must be JPEG, PNG or WebP');
    if (await this.prisma.storeMember.findFirst({ where: { userId: user.id }, select: { userId: true } }))
      throw new ApiError(409, 'ALREADY_SELLER', 'this account already belongs to a store');
    if (await this.prisma.storeApplication.findFirst({ where: { userId: user.id, status: 'pending' }, select: { id: true } }))
      throw new ApiError(409, 'APPLICATION_PENDING', 'an application is already waiting for review');
    if (!this.storage) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'photo storage is not configured');

    const id = randomUUID();
    const photoPaths: string[] = [];
    try {
      for (const f of files) {
        const key = `${id}/${randomUUID()}.webp`;
        await this.storage.put(key, await renderIssuePhoto(f.buffer));
        photoPaths.push(key);
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      this.log.error(`application photo upload failed: ${(e as Error).message}`);
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'could not store the photos, try again');
    }
    try {
      const row = await this.prisma.storeApplication.create({ data: { id, userId: user.id, applicantEmail: user.email, ...input, photoPaths } });
      return await toDto(row, this.storage);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ApiError(409, 'APPLICATION_PENDING', 'an application is already waiting for review');
      throw e;
    }
  }

  @Get('latest')
  async latest(@CurrentUser() user: AuthUser) {
    const row = await this.prisma.storeApplication.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    return { application: row && (await toDto(row, this.storage)) };
  }
}

/** Admin review of store applications. */
@ApiTags('admin')
@Controller('admin/store-applications')
@UseGuards(AuthGuard, AdminGuard)
@ApiBearerAuth()
export class AdminStoreApplicationsController {
  private readonly log = new Logger(AdminStoreApplicationsController.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APPLICATION_STORAGE) private readonly storage: ApplicationStorage | null,
    @Inject(MEDIA_STORAGE) private readonly media: MediaStorage | null,
  ) {}

  @Get()
  @ApiQuery({ name: 'status', required: false, enum: STATUSES })
  @ApiQuery({ name: 'cursor', required: false })
  async list(@Query('status') status?: string, @Query('cursor') cursor?: string) {
    if (status !== undefined && status !== '' && !(STATUSES as readonly string[]).includes(status))
      throw new ApiError(400, 'BAD_REQUEST', 'status must be pending, approved or rejected');
    const after = cursor ? decodeCursor(cursor) : null;
    const where = [Prisma.sql`TRUE`];
    if (status) where.push(Prisma.sql`status = ${status}`);
    if (after) where.push(Prisma.sql`(created_at, id) < (${after.at}::timestamptz, ${after.id}::uuid)`);
    const keys = await this.prisma.$queryRaw<{ id: string; created_at_text: string }[]>`
      SELECT id, created_at::text AS created_at_text FROM store_applications
      WHERE ${Prisma.join(where, ' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${Math.min(PAGE, MAX_PAGE) + 1}`;
    const page = keys.slice(0, PAGE);
    const last = page[page.length - 1];
    const rows = await this.prisma.storeApplication.findMany({ where: { id: { in: page.map((k) => k.id) } } });
    const profiles = await this.prisma.profile.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, fullName: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const items = await Promise.all(
      page.map(async (k) => {
        const r = byId.get(k.id)!;
        return {
          ...(await toDto(r, this.storage)),
          applicant: { id: r.userId, email: r.applicantEmail, fullName: profiles.find((p) => p.id === r.userId)?.fullName ?? null },
        };
      }),
    );
    return { items, nextCursor: keys.length > PAGE ? encodeCursor(last.created_at_text, last.id) : null };
  }

  /** Creates the ACTIVE store, copies the first photo to its public cover, makes the applicant its owner. */
  @Post(':id/approve')
  @HttpCode(200)
  @ApiBody({ schema: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, commissionBps: { type: 'integer', minimum: 0, maximum: 10000 } } } })
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const lat = b.lat === undefined ? null : coord(b.lat, 'lat', 90);
    const lng = b.lng === undefined ? null : coord(b.lng, 'lng', 180);
    const commissionBps = b.commissionBps === undefined ? undefined : bps(b.commissionBps);
    const app = await this.prisma.storeApplication.findUnique({ where: { id } });
    if (!app) throw new ApiError(404, 'NOT_FOUND', 'no such application');
    if (app.status !== 'pending') throw new ApiError(409, 'NOT_PENDING', `this application was already ${app.status}`);
    if (!this.storage || !this.media) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'photo storage is not configured');

    const storeId = randomUUID();
    const coverPath = `stores/${storeId}/${randomBytes(8).toString('hex')}`;
    try {
      const sizes = await renderPhoto(await this.storage.get(app.photoPaths[0]));
      for (const [size, buf] of Object.entries(sizes)) await this.media.put(`${coverPath}/${size}.webp`, buf);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      this.log.error(`cover copy for application ${id} failed: ${(e as Error).message}`);
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'could not copy the cover photo, try again');
    }
    return this.prisma.$transaction(async (tx) => {
      const store = await tx.store.create({
        data: {
          id: storeId,
          slug: storeSlug(app.name),
          name: app.name,
          category: app.category,
          address: app.address,
          district: app.district,
          description: app.description,
          lat,
          lng,
          coverPath,
          status: 'ACTIVE',
          ...(commissionBps !== undefined ? { commissionBps } : {}),
          members: { create: { userId: app.userId, role: 'owner' } },
        },
      });
      // Only a pending application flips; a lost race throws and rolls the store back.
      const flipped = await tx.storeApplication.updateMany({ where: { id, status: 'pending' }, data: { status: 'approved', reviewedAt: new Date(), storeId } });
      if (!flipped.count) throw new ApiError(409, 'NOT_PENDING', 'this application was already reviewed');
      const row = await tx.storeApplication.findUniqueOrThrow({ where: { id } });
      return { application: await toDto(row, this.storage), store: { id: store.id, slug: store.slug, name: store.name, status: store.status } };
    });
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiBody({ schema: { type: 'object', required: ['note'], properties: { note: { type: 'string', minLength: 1, maxLength: 500, description: 'Shown to the applicant' } } } })
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const note = parseRejectNote(body);
    const flipped = await this.prisma.storeApplication.updateMany({ where: { id, status: 'pending' }, data: { status: 'rejected', adminNote: note, reviewedAt: new Date() } });
    const row = await this.prisma.storeApplication.findUnique({ where: { id } });
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'no such application');
    if (!flipped.count) throw new ApiError(409, 'NOT_PENDING', `this application was already ${row.status}`);
    return toDto(row, this.storage);
  }
}
