-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'refunded';

-- AlterEnum
ALTER TYPE "ReservationStatus" ADD VALUE 'refunded';

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "refund_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "refund_error" TEXT,
ADD COLUMN     "refunded_at" TIMESTAMPTZ;


-- Invariants the refund job relies on (hand-written; Prisma has no CHECK syntax).
ALTER TABLE "payments" ADD CONSTRAINT "payments_refund_attempts_check" CHECK ("refund_attempts" >= 0);
ALTER TABLE "payments" ADD CONSTRAINT "payments_refunded_at_check" CHECK (("status" = 'refunded') = ("refunded_at" IS NOT NULL));
