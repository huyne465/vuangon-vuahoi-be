import { Body, Controller, Delete, Get, HttpCode, Inject, Logger, Put, UseGuards, type OnModuleInit } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { AuthGuard, OTP_MAX_AGE_SECONDS, CurrentUser, type AuthUser } from './auth.js';
import type { Profile } from './generated/prisma/client.js';
import { AUTH_ADMIN, type AuthAdmin } from './auth-admin.js';
import { ApiError } from './common/api-error.js';
import { refundPaid } from './ledger.js';
import { PrismaService } from './prisma.service.js';
import { parseProfile } from './profile.js';

const toProfileDto = (p: Profile) => ({ fullName: p.fullName, phone: p.phone });

@Controller('me')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class MeController implements OnModuleInit {
  private readonly log = new Logger('MeController');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUTH_ADMIN) private readonly authAdmin: AuthAdmin | null,
  ) {}

  onModuleInit() {
    if (!this.authAdmin) this.log.warn('SUPABASE_SECRET_KEY is not set: DELETE /me answers 503');
  }

  /** Who is signed in. `profile` is null until the user saves a name and phone number; `stores` is empty for buyers. */
  @Get()
  async me(@CurrentUser() user: AuthUser) {
    const [profile, memberships, [rescued]] = await Promise.all([
      this.prisma.profile.findUnique({ where: { id: user.id } }),
      this.prisma.storeMember.findMany({ where: { userId: user.id }, include: { store: true }, orderBy: { store: { name: 'asc' } } }),
      this.prisma.$queryRaw<{ bags: bigint; saved: bigint }[]>`
        SELECT coalesce(sum(r.picked_up_quantity), 0) AS bags,
               coalesce(sum((t.original_price - r.unit_price) * r.picked_up_quantity), 0) AS saved
        FROM reservations r
        JOIN bag_listings l ON l.id = r.listing_id
        JOIN bag_templates t ON t.id = l.template_id
        WHERE r.user_id = ${user.id}::uuid AND r.status = 'picked_up'`,
    ]);
    return {
      id: user.id,
      email: user.email,
      isAdmin: profile?.isAdmin ?? false,
      profile: profile && toProfileDto(profile),
      /** Bags picked up, and VND saved against the bags' original prices. */
      rescued: { bags: Number(rescued!.bags), saved: Number(rescued!.saved) },
      stores: memberships.map((m) => ({ id: m.store.id, slug: m.store.slug, name: m.store.name, role: m.role })),
    };
  }

  /** Creates or replaces the name and phone number the store sees on a reservation. */
  @Put('profile')
  async putProfile(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const data = parseProfile(body);
    const profile = await this.prisma.profile.upsert({
      where: { id: user.id },
      create: { id: user.id, ...data },
      update: data,
    });
    return toProfileDto(profile);
  }

  /**
   * Deletes the account. Store records stay but nothing identifies the person: upcoming tickets are cancelled and
   * restocked, emails are scrubbed from every ticket, profile and memberships go, then the Supabase Auth user.
   * Needs an email OTP sign-in from the last 5 minutes (`amr` claim), else 401 REAUTH_REQUIRED.
   * Safe to repeat: a retry after a failed Auth call finishes the job.
   */
  @Delete()
  @HttpCode(204)
  async deleteMe(@CurrentUser() user: AuthUser): Promise<void> {
    if (!this.authAdmin) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'account deletion is not configured');
    if (user.otpAt === null || Date.now() / 1000 - user.otpAt > OTP_MAX_AGE_SECONDS)
      throw new ApiError(401, 'REAUTH_REQUIRED', 'confirm with a fresh email code first');
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const upcoming = await tx.reservation.findMany({
        where: { userId: user.id, status: { in: ['reserved', 'pending_payment'] }, listing: { pickupStart: { gt: now } } },
        select: { id: true, listingId: true, quantity: true },
      });
      for (const t of upcoming) {
        // Same conditional flip as the buyer cancel, so a concurrent pickup or cancel never restocks twice.
        const flipped = await tx.reservation.updateMany({
          where: { id: t.id, status: { in: ['reserved', 'pending_payment'] }, listing: { pickupStart: { gt: now } } },
          data: { status: 'cancelled', cancelledAt: now, cancelledBy: 'buyer' },
        });
        if (flipped.count) {
          await tx.bagListing.update({ where: { id: t.listingId }, data: { quantityLeft: { increment: t.quantity } } });
          await refundPaid(tx, [t.id]);
        }
      }
      await tx.reservation.updateMany({ where: { userId: user.id }, data: { email: null } });
      await tx.storeMember.deleteMany({ where: { userId: user.id } });
      await tx.profile.deleteMany({ where: { id: user.id } });
    });
    try {
      await this.authAdmin.deleteUser(user.id);
    } catch {
      this.log.error(`deleting auth user ${user.id} failed after the data was removed`);
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'could not finish deleting the account, try again');
    }
  }
}
