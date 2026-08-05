// Pure, side-effect-free split calculation — kept separate from the service
// so it's trivial to property-test in isolation. Every amount here is an
// Int in minor currency units (cents); Float is never used for money.
export interface FeeSplit {
  platformFeeAmount: number;
  ownerAmount: number;
}

export function calculatePlatformFee(
  amountTotal: number,
  platformFeeBps: number,
): FeeSplit {
  if (!Number.isInteger(amountTotal) || amountTotal < 0) {
    throw new Error('amountTotal must be a non-negative integer (cents)');
  }
  if (!Number.isInteger(platformFeeBps) || platformFeeBps < 0) {
    throw new Error('platformFeeBps must be a non-negative integer');
  }

  // Fee always rounds down, the remainder goes to the owner — guarantees
  // platformFeeAmount + ownerAmount === amountTotal for every input.
  const platformFeeAmount = Math.floor((amountTotal * platformFeeBps) / 10000);
  const ownerAmount = amountTotal - platformFeeAmount;

  return { platformFeeAmount, ownerAmount };
}
