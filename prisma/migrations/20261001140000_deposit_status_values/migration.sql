-- New enum values only: PostgreSQL can't use a value (e.g. as a column
-- default) in the same transaction that added it.

-- CreateEnum
CREATE TYPE "DepositActionType" AS ENUM ('AUTHORIZED', 'CHARGED', 'FAILED', 'CAPTURED', 'RELEASED', 'REFUNDED', 'EXPIRED', 'CANCELED', 'RELEASE_FAILED');

-- AlterEnum
ALTER TYPE "DepositStatus" ADD VALUE 'PENDING';
ALTER TYPE "DepositStatus" ADD VALUE 'FAILED';
ALTER TYPE "DepositStatus" ADD VALUE 'CANCELED';

-- AlterEnum
ALTER TYPE "LedgerAccount" ADD VALUE 'DEPOSIT_HELD';
