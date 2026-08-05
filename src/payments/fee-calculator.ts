// Pure, side-effect-free split calculations — kept separate from any
// service so they're trivial to property-test in isolation. Every amount
// here is an Int in minor currency units (cents); Float is never used for
// money.

export interface BpsSplit {
  first: number;
  second: number;
}

// Splits `amount` into two integer parts by basis points, with the first
// part's share always rounded down and the remainder going to the second
// part — guarantees first + second === amount for every input, with no
// bias hidden in floating-point rounding.
export function splitByBps(amount: number, firstShareBps: number): BpsSplit {
  if (!Number.isInteger(amount) || amount < 0) {
    throw new Error('amount must be a non-negative integer (cents)');
  }
  if (!Number.isInteger(firstShareBps) || firstShareBps < 0) {
    throw new Error('firstShareBps must be a non-negative integer');
  }

  const first = Math.floor((amount * firstShareBps) / 10000);
  const second = amount - first;

  return { first, second };
}

export interface FeeSplit {
  platformFeeAmount: number;
  ownerAmount: number;
}

export function calculatePlatformFee(
  amountTotal: number,
  platformFeeBps: number,
): FeeSplit {
  const { first, second } = splitByBps(amountTotal, platformFeeBps);
  return { platformFeeAmount: first, ownerAmount: second };
}
