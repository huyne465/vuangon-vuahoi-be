-- CreateEnum
CREATE TYPE "Category" AS ENUM ('bakery', 'dinner', 'vegetarian', 'cafe', 'convenience');

-- CreateEnum
CREATE TYPE "StoreStatus" AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('open', 'paused', 'closed');

-- CreateTable
CREATE TABLE "stores" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "Category" NOT NULL,
    "description" TEXT,
    "address" TEXT NOT NULL,
    "district" TEXT,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "cover_path" TEXT,
    "logo_path" TEXT,
    "status" "StoreStatus" NOT NULL DEFAULT 'DRAFT',
    "commission_bps" INTEGER NOT NULL DEFAULT 1000,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "stores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bag_templates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "store_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "allergens" TEXT,
    "original_price" INTEGER NOT NULL,
    "sale_price" INTEGER NOT NULL,
    "image_path" TEXT,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "bag_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bag_listings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "template_id" UUID NOT NULL,
    "service_date" DATE NOT NULL,
    "quantity_total" INTEGER NOT NULL,
    "quantity_left" INTEGER NOT NULL,
    "pickup_start" TIMESTAMPTZ NOT NULL,
    "pickup_end" TIMESTAMPTZ NOT NULL,
    "status" "ListingStatus" NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "bag_listings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stores_slug_key" ON "stores"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "bag_templates_store_id_name_key" ON "bag_templates"("store_id", "name");

-- CreateIndex
CREATE INDEX "bag_listings_service_date_status_idx" ON "bag_listings"("service_date", "status");

-- CreateIndex
CREATE UNIQUE INDEX "bag_listings_template_id_service_date_key" ON "bag_listings"("template_id", "service_date");

-- AddForeignKey
ALTER TABLE "bag_templates" ADD CONSTRAINT "bag_templates_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bag_listings" ADD CONSTRAINT "bag_listings_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "bag_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Invariants the API relies on (hand-written; Prisma has no CHECK syntax).
ALTER TABLE "bag_templates"
    ADD CONSTRAINT "bag_templates_prices_check"
    CHECK ("sale_price" > 0 AND "sale_price" <= "original_price");

ALTER TABLE "bag_listings"
    ADD CONSTRAINT "bag_listings_stock_check"
    CHECK ("quantity_left" >= 0 AND "quantity_left" <= "quantity_total"),
    ADD CONSTRAINT "bag_listings_window_check"
    CHECK ("pickup_end" > "pickup_start");

ALTER TABLE "stores"
    ADD CONSTRAINT "stores_commission_check"
    CHECK ("commission_bps" BETWEEN 0 AND 10000);

-- Supabase exposes the public schema through its Data API. RLS with no policies keeps
-- anon/authenticated clients out; the API connects as the table owner and is unaffected.
ALTER TABLE "stores" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bag_templates" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bag_listings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "_prisma_migrations" ENABLE ROW LEVEL SECURITY;
