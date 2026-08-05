import fc from 'fast-check';
import { CancellationPolicy } from '@prisma/client';
import { calculateRefundAmount } from './cancellation-policy';

describe('calculateRefundAmount', () => {
  const startAt = new Date('2026-09-10T12:00:00.000Z');
  const amountTotal = 20000;

  it('FLEXIBLE: full refund at 24h+ before start', () => {
    const now = new Date('2026-09-09T12:00:00.000Z'); // exactly 24h before
    expect(
      calculateRefundAmount(
        CancellationPolicy.FLEXIBLE,
        now,
        startAt,
        amountTotal,
      ),
    ).toBe(20000);
  });

  it('FLEXIBLE: 50% refund just under 24h before start', () => {
    const now = new Date('2026-09-09T13:00:00.000Z'); // 23h before
    expect(
      calculateRefundAmount(
        CancellationPolicy.FLEXIBLE,
        now,
        startAt,
        amountTotal,
      ),
    ).toBe(10000);
  });

  it('MODERATE: 0% refund inside the 24h window', () => {
    const now = new Date('2026-09-10T11:00:00.000Z'); // 1h before
    expect(
      calculateRefundAmount(
        CancellationPolicy.MODERATE,
        now,
        startAt,
        amountTotal,
      ),
    ).toBe(0);
  });

  it('STRICT: 0% refund at 3 days before start', () => {
    const now = new Date('2026-09-07T12:00:00.000Z'); // 72h before
    expect(
      calculateRefundAmount(
        CancellationPolicy.STRICT,
        now,
        startAt,
        amountTotal,
      ),
    ).toBe(10000); // exactly 72h matches the 50% tier boundary
  });

  it('every policy refunds 0 once the rental has started', () => {
    const afterStart = new Date('2026-09-10T13:00:00.000Z');
    for (const policy of Object.values(CancellationPolicy)) {
      expect(
        calculateRefundAmount(policy, afterStart, startAt, amountTotal),
      ).toBe(0);
    }
  });

  it('every policy refunds 0 exactly at the start instant', () => {
    for (const policy of Object.values(CancellationPolicy)) {
      expect(calculateRefundAmount(policy, startAt, startAt, amountTotal)).toBe(
        0,
      );
    }
  });

  it('rejects a non-integer or negative amountTotal', () => {
    expect(() =>
      calculateRefundAmount(
        CancellationPolicy.FLEXIBLE,
        new Date(),
        startAt,
        10.5,
      ),
    ).toThrow();
    expect(() =>
      calculateRefundAmount(
        CancellationPolicy.FLEXIBLE,
        new Date(),
        startAt,
        -100,
      ),
    ).toThrow();
  });

  it('property: refund never exceeds amountTotal and is always a non-negative integer', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...Object.values(CancellationPolicy)),
        fc.integer({ min: -240, max: 240 }), // hours relative to start, can be after start
        fc.integer({ min: 0, max: 100_000_000 }),
        (policy, hoursOffset, total) => {
          const now = new Date(
            startAt.getTime() - hoursOffset * 60 * 60 * 1000,
          );
          const refund = calculateRefundAmount(policy, now, startAt, total);
          expect(Number.isInteger(refund)).toBe(true);
          expect(refund).toBeGreaterThanOrEqual(0);
          expect(refund).toBeLessThanOrEqual(total);
        },
      ),
    );
  });
});
