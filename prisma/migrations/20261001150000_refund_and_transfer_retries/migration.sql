-- Refunds are recorded before Stripe is called and retried; transfers get
-- an explicit kind and retry schedule (so stuck/backed-off rows no longer
-- block the payout queue).

-- CreateEnum
CREATE TYPE "TransferKind" AS ENUM ('RENTAL_PAYOUT', 'CANCELLATION_FEE');

-- AlterTable
ALTER TABLE "transfer_records" ADD COLUMN     "kind" "TransferKind" NOT NULL DEFAULT 'RENTAL_PAYOUT',
ADD COLUMN     "next_attempt_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "last_error" TEXT,
ADD COLUMN     "locked_until" TIMESTAMP(3),
ADD COLUMN     "next_attempt_at" TIMESTAMP(3),
ADD COLUMN     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "stripe_refund_id" DROP NOT NULL,
ALTER COLUMN "status" SET DEFAULT 'requested';

-- Existing data
-- Transfers made by the old cancellation flow belong to cancelled bookings
UPDATE "transfer_records" t
SET "kind" = 'CANCELLATION_FEE'
FROM "bookings" b
WHERE b."id" = t."booking_id" AND b."booking_status" = 'CANCELLED';

-- Keep the previous exponential backoff for rows waiting on a retry
UPDATE "transfer_records"
SET "next_attempt_at" = "updated_at" + (POWER(2, "attempts") * INTERVAL '1 minute')
WHERE "status" = 'FAILED';

-- CreateIndex
CREATE INDEX "transfer_records_status_next_attempt_at_idx" ON "transfer_records"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "refunds_status_next_attempt_at_idx" ON "refunds"("status", "next_attempt_at");
