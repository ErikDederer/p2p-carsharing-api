-- Deposit lifecycle: a new deposit starts PENDING (it used to start as
-- AUTHORIZED before any card was authorized), release is scheduled and
-- retried independently of the payout, and every action is audited.

-- AlterTable
ALTER TABLE "deposits" ADD COLUMN     "authorization_expires_at" TIMESTAMP(3),
ADD COLUMN     "last_error" TEXT,
ADD COLUMN     "locked_until" TIMESTAMP(3),
ADD COLUMN     "release_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "release_due_at" TIMESTAMP(3),
ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- CreateTable
CREATE TABLE "deposit_actions" (
    "id" TEXT NOT NULL,
    "deposit_id" TEXT NOT NULL,
    "type" "DepositActionType" NOT NULL,
    "amount" INTEGER,
    "reason" TEXT,
    "actor_id" TEXT,
    "stripe_object_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deposit_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "deposit_actions_deposit_id_idx" ON "deposit_actions"("deposit_id");

-- CreateIndex
CREATE INDEX "deposits_status_release_due_at_idx" ON "deposits"("status", "release_due_at");

-- AddForeignKey
ALTER TABLE "deposit_actions" ADD CONSTRAINT "deposit_actions_deposit_id_fkey" FOREIGN KEY ("deposit_id") REFERENCES "deposits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Recover deposits stuck by the old behaviour, so the release job returns
-- them to renters:
--  * cancelled / expired bookings — cancelling never released the deposit
UPDATE "deposits" d
SET "release_due_at" = CURRENT_TIMESTAMP
FROM "bookings" b
WHERE b."id" = d."booking_id"
  AND b."booking_status" IN ('CANCELLED', 'EXPIRED')
  AND d."status" IN ('AUTHORIZED', 'CHARGED')
  AND d."captured_amount" IS NULL;

--  * completed bookings — release only rode along with a successful payout
--    and was never retried; due at the end of the payout hold window
UPDATE "deposits" d
SET "release_due_at" = COALESCE(p."dispute_window_ends_at", CURRENT_TIMESTAMP)
FROM "bookings" b
LEFT JOIN "payments" p ON p."booking_id" = b."id"
WHERE b."id" = d."booking_id"
  AND b."booking_status" = 'COMPLETED'
  AND d."status" IN ('AUTHORIZED', 'CHARGED')
  AND d."captured_amount" IS NULL;
