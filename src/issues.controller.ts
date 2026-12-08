import { randomUUID } from 'node:crypto';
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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AdminGuard } from './admin.controller.js';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import { ApiError } from './common/api-error.js';
import { Prisma } from './generated/prisma/client.js';
import {
  ISSUE_STORAGE,
  ISSUE_WINDOW_MS,
  MAX_DESCRIPTION,
  parseDescription,
  parseNote,
  renderIssuePhoto,
  type IssueStorage,
} from './issues.js';
import { refundPaid, reverseSale } from './ledger.js';
import { isJpegOrPng } from './media-storage.js';
import { PrismaService } from './prisma.service.js';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const STATUSES = ['pending', 'approved', 'rejected'] as const;

interface UploadedPhoto {
  buffer: Buffer;
  size: number;
}

/** A buyer reports a faulty bag (with a photo) within 2 hours after pickup. */
@ApiTags('reservations')
@Controller('me/reservations')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class IssuesController {
  private readonly log = new Logger(IssuesController.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ISSUE_STORAGE) private readonly storage: IssueStorage | null,
  ) {}

  /** Another buyer's ticket is simply not found. Refund happens only after an admin approves. */
  @Post(':id/issue')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['photo', 'description'],
      properties: { photo: { type: 'string', format: 'binary', description: 'JPG or PNG, up to 5 MB' }, description: { type: 'string', maxLength: MAX_DESCRIPTION } },
    },
  })
  @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: MAX_PHOTO_BYTES, files: 1 } }))
  async report(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown> | undefined,
    @UploadedFile() file: UploadedPhoto | undefined,
  ) {
    const ticket = await this.prisma.reservation.findFirst({
      where: { id, userId: user.id },
      select: { status: true, pickedUpAt: true, issue: { select: { id: true } } },
    });
    if (!ticket) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'no such ticket');
    if (ticket.status !== 'picked_up' || !ticket.pickedUpAt) throw new ApiError(409, 'NOT_PICKED_UP', 'only a picked-up ticket can be reported');
    if (Date.now() > ticket.pickedUpAt.getTime() + ISSUE_WINDOW_MS)
      throw new ApiError(422, 'ISSUE_WINDOW_CLOSED', 'a bag can be reported within 2 hours after pickup');
    if (ticket.issue) throw new ApiError(409, 'ISSUE_EXISTS', 'this ticket was already reported');
    const description = parseDescription(body?.description);
    if (!file?.buffer?.length) throw new ApiError(400, 'BAD_PHOTO', 'send the photo as multipart field "photo"');
    if (!isJpegOrPng(file.buffer)) throw new ApiError(400, 'BAD_PHOTO', 'the photo must be a JPEG or PNG');
    if (!this.storage) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'photo storage is not configured');

    const webp = await renderIssuePhoto(file.buffer);
    const photoPath = `${id}/${randomUUID()}.webp`;
    try {
      await this.storage.put(photoPath, webp);
    } catch (e) {
      this.log.error(`issue photo upload for ${id} failed: ${(e as Error).message}`);
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'could not store the photo, try again');
    }
    try {
      const issue = await this.prisma.reservationIssue.create({ data: { reservationId: id, userId: user.id, description, photoPath } });
      return { id: issue.id, status: issue.status, description: issue.description, createdAt: issue.createdAt.toISOString() };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ApiError(409, 'ISSUE_EXISTS', 'this ticket was already reported');
      throw e;
    }
  }
}

/** Admin review of faulty-bag reports. */
@ApiTags('admin')
@Controller('admin/issues')
@UseGuards(AuthGuard, AdminGuard)
@ApiBearerAuth()
export class AdminIssuesController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ISSUE_STORAGE) private readonly storage: IssueStorage | null,
  ) {}

  // ponytail: newest 100, no paging; add a cursor like /admin/reservations when the queue outgrows that.
  @Get()
  @ApiQuery({ name: 'status', required: false, enum: STATUSES })
  async list(@Query('status') status?: string) {
    if (status !== undefined && !(STATUSES as readonly string[]).includes(status))
      throw new ApiError(400, 'BAD_REQUEST', 'status must be pending, approved or rejected');
    const rows = await this.prisma.reservationIssue.findMany({
      where: { status },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        reservation: {
          include: {
            payments: { where: { status: { in: ['succeeded', 'refund_due', 'refunded'] } }, select: { amountVnd: true, status: true } },
            listing: { include: { template: { include: { store: { select: { id: true, name: true } } } } } },
          },
        },
      },
    });
    const items = await Promise.all(
      rows.map(async (i) => {
        const r = i.reservation;
        return {
          id: i.id,
          status: i.status,
          description: i.description,
          adminNote: i.adminNote,
          createdAt: i.createdAt.toISOString(),
          resolvedAt: i.resolvedAt?.toISOString() ?? null,
          resolvedBy: i.resolvedBy,
          photoUrl: this.storage ? await this.storage.signedUrl(i.photoPath).catch(() => null) : null,
          reservation: {
            id: r.id,
            code: r.code,
            status: r.status,
            quantity: r.quantity,
            unitPrice: r.unitPrice,
            totalPrice: r.unitPrice * r.quantity,
            paidVnd: r.payments.reduce((n, p) => n + p.amountVnd, 0),
            pickedUpAt: r.pickedUpAt?.toISOString() ?? null,
            bagName: r.listing.template.name,
          },
          store: r.listing.template.store,
          user: { id: i.userId, email: r.email },
        };
      }),
    );
    return { items };
  }

  /** Marks it approved; a ticket paid online goes to the refund job (VNPay), one paid at the store is only recorded. */
  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.resolve(id, admin, 'approved', null);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiBody({ schema: { type: 'object', required: ['note'], properties: { note: { type: 'string', description: 'Shown to the buyer' } } } })
  reject(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.resolve(id, admin, 'rejected', parseNote(body));
  }

  private async resolve(id: string, admin: AuthUser, status: 'approved' | 'rejected', note: string | null) {
    return this.prisma.$transaction(async (tx) => {
      // Only a pending report flips, so a double click refunds once.
      const flipped = await tx.reservationIssue.updateMany({
        where: { id, status: 'pending' },
        data: { status, adminNote: note, resolvedAt: new Date(), resolvedBy: admin.id },
      });
      const issue = await tx.reservationIssue.findUnique({ where: { id } });
      if (!issue) throw new ApiError(404, 'NOT_FOUND', 'no such report');
      if (!flipped.count) throw new ApiError(409, 'ISSUE_RESOLVED', `this report was already ${issue.status}`);
      if (status === 'approved') {
        await refundPaid(tx, [issue.reservationId]);
        await reverseSale(tx, issue.reservationId); // the pickup booked the store's share: take it back
      }
      return { id: issue.id, status: issue.status, adminNote: issue.adminNote, resolvedAt: issue.resolvedAt?.toISOString() ?? null };
    });
  }
}
