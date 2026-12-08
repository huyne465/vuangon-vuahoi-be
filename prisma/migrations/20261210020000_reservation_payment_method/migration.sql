-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "payment_method" TEXT NOT NULL DEFAULT 'online';

-- Hand-written; Prisma has no CHECK syntax.
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_payment_method_check" CHECK ("payment_method" IN ('online', 'cash'));

-- Backfill: tickets with no payment and no hold were paid at the counter.
UPDATE "reservations" r SET "payment_method" = 'cash'
WHERE r."hold_expires_at" IS NULL AND NOT EXISTS (SELECT 1 FROM "payments" p WHERE p."reservation_id" = r."id");
