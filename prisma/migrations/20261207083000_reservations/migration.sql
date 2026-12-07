-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('reserved');

-- CreateTable
CREATE TABLE "reservations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "service_date" DATE NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "qr_token" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'reserved',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reservations_code_key" ON "reservations"("code");

-- CreateIndex
CREATE UNIQUE INDEX "reservations_qr_token_key" ON "reservations"("qr_token");

-- CreateIndex
CREATE INDEX "reservations_user_id_service_date_idx" ON "reservations"("user_id", "service_date");

-- CreateIndex
CREATE UNIQUE INDEX "reservations_user_id_idempotency_key_key" ON "reservations"("user_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "bag_listings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Invariants the API relies on (hand-written; Prisma has no CHECK syntax).
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_quantity_check"
    CHECK ("quantity" BETWEEN 1 AND 3);
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_unit_price_check"
    CHECK ("unit_price" >= 0);

-- Only the API (table owner) reads this; RLS with no policies shuts out the Data API roles.
ALTER TABLE "reservations" ENABLE ROW LEVEL SECURITY;
