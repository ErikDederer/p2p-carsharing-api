import { CancellationPolicy } from '@prisma/client';

export interface CancellationTier {
  // Cancelling at least this many hours before the booking's start gets
  // this refund. Tiers must be sorted descending by minHoursBeforeStart —
  // the first matching tier wins.
  minHoursBeforeStart: number;
  refundBps: number;
}

export interface CancellationPolicyDefinition {
  tiers: CancellationTier[];
  // Refund share if cancelled at or after the booking's start — the car
  // was already handed over (or about to be), so this is always low/zero
  // by default.
  afterStartRefundBps: number;
}

// ASSUMPTION (not specified by the business): concrete hour thresholds and
// percentages below are a reasonable industry-standard default, not a
// confirmed policy — flag this to product/ops before relying on it in
// production. Every number lives here, nowhere else in the codebase.
export const CANCELLATION_POLICIES: Record<
  CancellationPolicy,
  CancellationPolicyDefinition
> = {
  FLEXIBLE: {
    tiers: [
      { minHoursBeforeStart: 24, refundBps: 10000 }, // 100%
      { minHoursBeforeStart: 0, refundBps: 5000 }, // 50%
    ],
    afterStartRefundBps: 0,
  },
  MODERATE: {
    tiers: [
      { minHoursBeforeStart: 72, refundBps: 10000 },
      { minHoursBeforeStart: 24, refundBps: 5000 },
      { minHoursBeforeStart: 0, refundBps: 0 },
    ],
    afterStartRefundBps: 0,
  },
  STRICT: {
    tiers: [
      { minHoursBeforeStart: 168, refundBps: 10000 }, // 7 days
      { minHoursBeforeStart: 72, refundBps: 5000 },
      { minHoursBeforeStart: 0, refundBps: 0 },
    ],
    afterStartRefundBps: 0,
  },
};

export function calculateRefundAmount(
  policy: CancellationPolicy,
  now: Date,
  startAt: Date,
  amountTotal: number,
): number {
  if (!Number.isInteger(amountTotal) || amountTotal < 0) {
    throw new Error('amountTotal must be a non-negative integer (cents)');
  }

  const definition = CANCELLATION_POLICIES[policy];

  if (now.getTime() >= startAt.getTime()) {
    return Math.floor((amountTotal * definition.afterStartRefundBps) / 10000);
  }

  const hoursUntilStart =
    (startAt.getTime() - now.getTime()) / (60 * 60 * 1000);
  const tier =
    definition.tiers.find((t) => hoursUntilStart >= t.minHoursBeforeStart) ??
    definition.tiers[definition.tiers.length - 1];

  return Math.floor((amountTotal * tier.refundBps) / 10000);
}
