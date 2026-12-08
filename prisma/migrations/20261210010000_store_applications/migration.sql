-- CreateTable
CREATE TABLE "store_applications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "applicant_email" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "name" TEXT NOT NULL,
    "category" "Category" NOT NULL,
    "address" TEXT NOT NULL,
    "district" TEXT,
    "phone" TEXT NOT NULL,
    "description" TEXT,
    "tax_code" TEXT NOT NULL,
    "photo_paths" TEXT[],
    "admin_note" TEXT,
    "store_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMPTZ,

    CONSTRAINT "store_applications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "store_applications_status_created_at_idx" ON "store_applications"("status", "created_at");

-- At most one pending application per user.
CREATE UNIQUE INDEX "store_applications_one_pending_key" ON "store_applications"("user_id") WHERE "status" = 'pending';

-- AddForeignKey
ALTER TABLE "store_applications" ADD CONSTRAINT "store_applications_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "store_applications" ADD CONSTRAINT "store_applications_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected'));
ALTER TABLE "store_applications" ADD CONSTRAINT "store_applications_photos_check" CHECK (cardinality("photo_paths") BETWEEN 1 AND 3);

ALTER TABLE "store_applications" ENABLE ROW LEVEL SECURITY;
