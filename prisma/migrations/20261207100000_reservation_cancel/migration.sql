-- AlterEnum
ALTER TYPE "ReservationStatus" ADD VALUE 'cancelled';

-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "cancelled_at" TIMESTAMPTZ;

