// Seeds the demo catalog. Safe to re-run: stores/templates are upserted, and listings
// for today + tomorrow (VN time) are created if missing without touching live stock.
import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { vnDate } from '../src/common/vn-time.js';
import { SEED_STORES, buildListings } from './seed-plan.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

async function main() {
  for (const { templates, pickup: _pickup, ...store } of SEED_STORES) {
    const data = { ...store, status: 'ACTIVE' as const };
    const saved = await prisma.store.upsert({
      where: { slug: store.slug },
      update: data,
      create: data,
    });
    for (const { quantity: _quantity, ...template } of templates) {
      await prisma.bagTemplate.upsert({
        where: { storeId_name: { storeId: saved.id, name: template.name } },
        update: template,
        create: { ...template, storeId: saved.id },
      });
    }
  }

  const templates = await prisma.bagTemplate.findMany({ include: { store: true } });
  const templateId = new Map(templates.map((t) => [`${t.store.slug}/${t.name}`, t.id]));

  for (const l of buildListings(SEED_STORES, vnDate())) {
    const id = templateId.get(`${l.storeSlug}/${l.templateName}`);
    if (!id) throw new Error(`template not seeded: ${l.storeSlug}/${l.templateName}`);
    const serviceDate = new Date(`${l.serviceDate}T00:00:00Z`);
    await prisma.bagListing.upsert({
      where: { templateId_serviceDate: { templateId: id, serviceDate } },
      update: {},
      create: {
        templateId: id,
        serviceDate,
        quantityTotal: l.quantityTotal,
        quantityLeft: l.quantityLeft,
        pickupStart: l.pickupStart,
        pickupEnd: l.pickupEnd,
      },
    });
  }

  const [stores, bags, listings] = await Promise.all([
    prisma.store.count(),
    prisma.bagTemplate.count(),
    prisma.bagListing.count(),
  ]);
  console.log(`seeded: ${stores} stores, ${bags} bag templates, ${listings} listings`);
}

await main().finally(() => prisma.$disconnect());
