import fc from 'fast-check';
import { calculatePlatformFee } from './fee-calculator';

describe('calculatePlatformFee — invariants', () => {
  it('platformFeeAmount + ownerAmount always equals amountTotal', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }), // up to 1,000,000.00 in the platform's currency
        fc.integer({ min: 0, max: 10_000 }), // 0%..100% in basis points
        (amountTotal, platformFeeBps) => {
          const { platformFeeAmount, ownerAmount } = calculatePlatformFee(
            amountTotal,
            platformFeeBps,
          );
          expect(platformFeeAmount + ownerAmount).toBe(amountTotal);
        },
      ),
    );
  });

  it('the fee always rounds down (never takes more than the exact bps share)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amountTotal, platformFeeBps) => {
          const { platformFeeAmount } = calculatePlatformFee(
            amountTotal,
            platformFeeBps,
          );
          expect(platformFeeAmount).toBe(
            Math.floor((amountTotal * platformFeeBps) / 10000),
          );
          expect(platformFeeAmount).toBeLessThanOrEqual(amountTotal);
        },
      ),
    );
  });

  it('both parts are always non-negative integers', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amountTotal, platformFeeBps) => {
          const { platformFeeAmount, ownerAmount } = calculatePlatformFee(
            amountTotal,
            platformFeeBps,
          );
          expect(Number.isInteger(platformFeeAmount)).toBe(true);
          expect(Number.isInteger(ownerAmount)).toBe(true);
          expect(platformFeeAmount).toBeGreaterThanOrEqual(0);
          expect(ownerAmount).toBeGreaterThanOrEqual(0);
        },
      ),
    );
  });

  it('rejects non-integer or negative amountTotal', () => {
    expect(() => calculatePlatformFee(10.5, 2500)).toThrow();
    expect(() => calculatePlatformFee(-100, 2500)).toThrow();
  });
});
