-- Webhook events get an explicit processing state so that receiving an
-- event (answered 2xx to Stripe) and successfully applying it are tracked
-- separately, with retries, crash-safe locking and a dead letter.

-- CreateEnum
CREATE TYPE "WebhookEventStatus" AS ENUM ('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'DEAD_LETTER');

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "dispute_status" TEXT,
ADD COLUMN     "disputed_at" TIMESTAMP(3),
ADD COLUMN     "last_reconciled_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "webhook_events" ADD COLUMN     "account" TEXT,
ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "locked_until" TIMESTAMP(3),
ADD COLUMN     "next_attempt_at" TIMESTAMP(3),
ADD COLUMN     "object_id" TEXT,
ADD COLUMN     "status" "WebhookEventStatus" NOT NULL DEFAULT 'RECEIVED',
ADD COLUMN     "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Existing rows. Before this migration a processing error was stored in
-- "error" while the row was still marked processed, and Stripe redeliveries
-- were dropped as duplicates — those events were effectively lost. They are
-- re-queued as FAILED so the retry job applies them now (handlers re-read
-- the current object from Stripe, so replaying an old event is safe).
UPDATE "webhook_events"
SET "object_id" = "payload" -> 'data' -> 'object' ->> 'id',
    "account"   = "payload" ->> 'account';

UPDATE "webhook_events"
SET "status" = 'PROCESSED', "attempts" = 1
WHERE "processed_at" IS NOT NULL AND "error" IS NULL;

UPDATE "webhook_events"
SET "status" = 'FAILED', "attempts" = 1, "processed_at" = NULL,
    "next_attempt_at" = CURRENT_TIMESTAMP
WHERE "error" IS NOT NULL;

-- CreateIndex
CREATE INDEX "webhook_events_status_next_attempt_at_idx" ON "webhook_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_events_object_id_idx" ON "webhook_events"("object_id");
