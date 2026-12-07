-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "confirmation_email_sent_at" TIMESTAMPTZ,
ADD COLUMN     "email" TEXT,
ADD COLUMN     "email_attempts" INTEGER NOT NULL DEFAULT 0;
