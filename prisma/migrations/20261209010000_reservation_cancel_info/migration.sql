-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "cancel_email_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "cancel_email_sent_at" TIMESTAMPTZ,
ADD COLUMN     "cancel_note" TEXT,
ADD COLUMN     "cancel_reason" TEXT,
ADD COLUMN     "cancelled_by" TEXT;

-- Hand-written; Prisma has no CHECK syntax.
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_cancelled_by_check" CHECK ("cancelled_by" IN ('buyer', 'store', 'system'));
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_cancel_reason_check" CHECK ("cancel_reason" IN ('sold_out', 'closed', 'other'));
