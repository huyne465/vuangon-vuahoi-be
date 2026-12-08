-- CreateTable
CREATE TABLE "reservation_issues" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "reservation_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "photo_path" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "admin_note" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ,
    "resolved_by" UUID,

    CONSTRAINT "reservation_issues_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reservation_issues_reservation_id_key" ON "reservation_issues"("reservation_id");

-- CreateIndex
CREATE INDEX "reservation_issues_status_created_at_idx" ON "reservation_issues"("status", "created_at");

-- AddForeignKey
ALTER TABLE "reservation_issues" ADD CONSTRAINT "reservation_issues_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reservation_issues" ADD CONSTRAINT "reservation_issues_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected'));
ALTER TABLE "reservation_issues" ADD CONSTRAINT "reservation_issues_description_check" CHECK (char_length("description") BETWEEN 1 AND 1000);

ALTER TABLE "reservation_issues" ENABLE ROW LEVEL SECURITY;
