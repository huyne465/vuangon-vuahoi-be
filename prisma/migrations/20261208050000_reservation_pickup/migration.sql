-- AlterEnum
ALTER TYPE "ReservationStatus" ADD VALUE 'picked_up';

-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "picked_up_at" TIMESTAMPTZ,
ADD COLUMN     "picked_up_by" UUID,
ADD COLUMN     "picked_up_quantity" INTEGER;


ALTER TABLE "reservations" ADD CONSTRAINT "reservations_picked_up_quantity_check"
  CHECK ("picked_up_quantity" IS NULL OR ("picked_up_quantity" BETWEEN 1 AND 3));
