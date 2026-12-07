-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "settlement_id" UUID;

-- CreateTable
CREATE TABLE "store_settlements" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "store_id" UUID NOT NULL,
    "period_from" DATE NOT NULL,
    "period_to" DATE NOT NULL,
    "tickets" INTEGER NOT NULL,
    "bags" INTEGER NOT NULL,
    "collected_vnd" INTEGER NOT NULL,
    "commission_bps" INTEGER NOT NULL,
    "commission_vnd" INTEGER NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID NOT NULL,

    CONSTRAINT "store_settlements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "store_settlements_store_id_created_at_idx" ON "store_settlements"("store_id", "created_at");

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "store_settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "store_settlements" ADD CONSTRAINT "store_settlements_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "store_settlements" ADD CONSTRAINT "store_settlements_check"
  CHECK ("period_from" <= "period_to" AND "tickets" >= 0 AND "bags" >= 0 AND "collected_vnd" >= 0
         AND "commission_vnd" >= 0 AND "commission_bps" BETWEEN 0 AND 10000);

ALTER TABLE "store_settlements" ENABLE ROW LEVEL SECURITY;
