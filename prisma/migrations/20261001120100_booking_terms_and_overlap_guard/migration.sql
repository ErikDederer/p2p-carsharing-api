-- 1. Snapshot of the agreed booking terms + lifecycle timestamps.
--    Columns are added nullable, backfilled from existing data, then made
--    NOT NULL — so the migration also works on a table that already has rows.

ALTER TABLE "bookings"
ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'eur',
ADD COLUMN "price_per_day_cents" INTEGER,
ADD COLUMN "total_price_cents" INTEGER,
ADD COLUMN "deposit_amount_cents" INTEGER,
ADD COLUMN "cancellation_policy" "CancellationPolicy",
ADD COLUMN "confirmed_at" TIMESTAMP(3),
ADD COLUMN "payment_due_at" TIMESTAMP(3),
ADD COLUMN "picked_up_at" TIMESTAMP(3),
ADD COLUMN "returned_at" TIMESTAMP(3),
ADD COLUMN "cancelled_at" TIMESTAMP(3),
ADD COLUMN "cancelled_by" "BookingActor",
ADD COLUMN "cancellation_reason" TEXT;

-- Existing rows: totals come from the Decimal columns the booking already
-- stored; the per-day price and the cancellation policy were never stored,
-- so they are taken from the car as it is now (best available value).
UPDATE "bookings" b
SET "price_per_day_cents"  = ROUND(c."price_per_day" * 100)::INTEGER,
    "total_price_cents"    = ROUND(b."total_price" * 100)::INTEGER,
    "deposit_amount_cents" = ROUND(b."deposit_amount" * 100)::INTEGER,
    "cancellation_policy"  = c."cancellation_policy"
FROM "cars" c
WHERE c."id" = b."car_id";

-- Existing CONFIRMED rows get no payment_due_at on purpose: the expiry job
-- skips them instead of suddenly expiring legacy bookings on deploy.
UPDATE "bookings" SET "confirmed_at" = "updated_at"
WHERE "booking_status" IN ('CONFIRMED', 'COMPLETED');

UPDATE "bookings" SET "cancelled_at" = "updated_at"
WHERE "booking_status" = 'CANCELLED';

ALTER TABLE "bookings"
ALTER COLUMN "price_per_day_cents" SET NOT NULL,
ALTER COLUMN "total_price_cents" SET NOT NULL,
ALTER COLUMN "deposit_amount_cents" SET NOT NULL,
ALTER COLUMN "cancellation_policy" SET NOT NULL;

ALTER TABLE "bookings"
ADD CONSTRAINT "bookings_end_after_start" CHECK ("end_at" > "start_at"),
ADD CONSTRAINT "bookings_amounts_non_negative" CHECK (
  "price_per_day_cents" >= 0
  AND "total_price_cents" >= 0
  AND "deposit_amount_cents" >= 0
);

-- CreateIndex
CREATE INDEX "bookings_car_id_booking_status_idx" ON "bookings"("car_id", "booking_status");

-- CreateIndex
CREATE INDEX "bookings_booking_status_payment_due_at_idx" ON "bookings"("booking_status", "payment_due_at");

-- 2. Double-booking guard, enforced by PostgreSQL itself so concurrent
--    confirmations can't both succeed. Half-open ranges [start, end):
--    back-to-back bookings are allowed. Only states that actually hold the
--    car are covered — PENDING requests don't block each other.
--
--    btree_gist provides the gist "=" operator class for car_id. It goes
--    into the "extensions" schema (Supabase's convention; created here for
--    plain PostgreSQL such as CI).
CREATE SCHEMA IF NOT EXISTS "extensions";
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA "extensions";

-- Fail with a readable message instead of a bare constraint error if the
-- existing data already contains overlapping active bookings; they have to
-- be resolved by hand before this migration can be applied.
DO $$
DECLARE
  conflicts INTEGER;
BEGIN
  SELECT COUNT(*) INTO conflicts
  FROM "bookings" a
  JOIN "bookings" b
    ON a."car_id" = b."car_id"
   AND a."id" < b."id"
   AND a."booking_status" IN ('CONFIRMED', 'IN_PROGRESS')
   AND b."booking_status" IN ('CONFIRMED', 'IN_PROGRESS')
   AND tsrange(a."start_at", a."end_at", '[)') && tsrange(b."start_at", b."end_at", '[)');
  IF conflicts > 0 THEN
    RAISE EXCEPTION 'bookings_no_overlap: % pair(s) of overlapping active bookings exist, resolve them before migrating', conflicts;
  END IF;
END $$;

ALTER TABLE "bookings"
ADD CONSTRAINT "bookings_no_overlap" EXCLUDE USING gist (
  "car_id" WITH =,
  tsrange("start_at", "end_at", '[)') WITH &&
) WHERE ("booking_status" IN ('CONFIRMED', 'IN_PROGRESS'));
