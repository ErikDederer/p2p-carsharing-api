import { DepositHoldStrategy } from '@prisma/client';
import { decideDepositHoldStrategy } from './deposit-hold-strategy';

describe('decideDepositHoldStrategy', () => {
  const now = new Date('2026-09-01T00:00:00.000Z');
  const payoutHoldHours = 48;
  const depositMaxHoldDays = 25;

  it('uses AUTH_HOLD for a short rental well within the max hold window', () => {
    const bookingEndAt = new Date('2026-09-05T00:00:00.000Z'); // 4 days later
    expect(
      decideDepositHoldStrategy(
        now,
        bookingEndAt,
        payoutHoldHours,
        depositMaxHoldDays,
      ),
    ).toBe(DepositHoldStrategy.AUTH_HOLD);
  });

  it('uses CHARGE_AND_REFUND for a rental that would exceed the max hold window', () => {
    const bookingEndAt = new Date('2026-10-15T00:00:00.000Z'); // 44 days later
    expect(
      decideDepositHoldStrategy(
        now,
        bookingEndAt,
        payoutHoldHours,
        depositMaxHoldDays,
      ),
    ).toBe(DepositHoldStrategy.CHARGE_AND_REFUND);
  });

  it('accounts for the payout hold hours, not just the rental length', () => {
    // Rental itself is 24.5 days — under the 25-day cap — but the extra 48h
    // dispute window pushes the actual hold requirement just over it.
    const bookingEndAt = new Date(now.getTime() + 24.5 * 24 * 60 * 60 * 1000);
    expect(
      decideDepositHoldStrategy(
        now,
        bookingEndAt,
        payoutHoldHours,
        depositMaxHoldDays,
      ),
    ).toBe(DepositHoldStrategy.CHARGE_AND_REFUND);
  });

  it('is exactly at the boundary -> AUTH_HOLD (not strictly greater than the max)', () => {
    const resolvesInDays = depositMaxHoldDays;
    const bookingEndAt = new Date(
      now.getTime() +
        resolvesInDays * 24 * 60 * 60 * 1000 -
        payoutHoldHours * 60 * 60 * 1000,
    );
    expect(
      decideDepositHoldStrategy(
        now,
        bookingEndAt,
        payoutHoldHours,
        depositMaxHoldDays,
      ),
    ).toBe(DepositHoldStrategy.AUTH_HOLD);
  });
});
