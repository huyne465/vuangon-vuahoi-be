import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { AuthUser } from './auth.js';
import { ApiError } from './common/api-error.js';
import type { StoreRole } from './generated/prisma/client.js';
import { PrismaService } from './prisma.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_ONLY = 'storeOwnerOnly';

/** Marks a `/store/:storeId/...` route that staff may not call. */
export const OwnerOnly = () => SetMetadata(OWNER_ONLY, true);

export type StoreRequest = Request & { user?: AuthUser; storeRole?: StoreRole };

/**
 * Guards every `/store/:storeId/...` route. Use it after AuthGuard:
 * `@UseGuards(AuthGuard, StoreAccessGuard)`. The role is read from `store_members`, never from the token.
 * - `:storeId` not a uuid: 400.
 * - Not a member (or the store does not exist): 403 FORBIDDEN, the same answer, so ids cannot be probed.
 * - Route marked `@OwnerOnly()` and the member is staff: 403.
 * On success the member's role is on `req.storeRole`; read it with `@Req()`.
 */
@Injectable()
export class StoreAccessGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<StoreRequest>();
    const storeId = req.params.storeId;
    if (typeof storeId !== 'string' || !UUID.test(storeId)) throw new ApiError(400, 'BAD_REQUEST', 'invalid store id');
    const member = await this.prisma.storeMember.findUnique({
      where: { storeId_userId: { storeId, userId: req.user!.id } },
    });
    const ownerOnly = this.reflector.getAllAndOverride<boolean>(OWNER_ONLY, [ctx.getHandler(), ctx.getClass()]);
    if (!member || (ownerOnly && member.role !== 'owner')) throw new ApiError(403, 'FORBIDDEN', 'not a member of this store');
    req.storeRole = member.role;
    return true;
  }
}
