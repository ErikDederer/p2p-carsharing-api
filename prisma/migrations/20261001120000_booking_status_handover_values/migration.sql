-- New booking states. Kept in their own migration: PostgreSQL does not
-- allow a freshly added enum value to be used (e.g. in the exclusion
-- constraint's WHERE clause) inside the same transaction that added it.

-- CreateEnum
CREATE TYPE "BookingActor" AS ENUM ('RENTER', 'OWNER', 'ADMIN', 'SYSTEM');

-- AlterEnum
ALTER TYPE "BookingStatus" ADD VALUE 'IN_PROGRESS';
ALTER TYPE "BookingStatus" ADD VALUE 'EXPIRED';
