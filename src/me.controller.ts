import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { AuthGuard, CurrentUser, type AuthUser } from './auth.js';
import type { Profile } from './generated/prisma/client.js';
import { PrismaService } from './prisma.service.js';
import { parseProfile } from './profile.js';

const toProfileDto = (p: Profile) => ({ fullName: p.fullName, phone: p.phone });

@Controller('me')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class MeController {
  constructor(private readonly prisma: PrismaService) {}

  /** Who is signed in. `profile` is null until the user saves a name and phone number; `stores` is empty for buyers. */
  @Get()
  async me(@CurrentUser() user: AuthUser) {
    const [profile, memberships] = await Promise.all([
      this.prisma.profile.findUnique({ where: { id: user.id } }),
      this.prisma.storeMember.findMany({ where: { userId: user.id }, include: { store: true }, orderBy: { store: { name: 'asc' } } }),
    ]);
    return {
      id: user.id,
      email: user.email,
      isAdmin: profile?.isAdmin ?? false,
      profile: profile && toProfileDto(profile),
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
}
