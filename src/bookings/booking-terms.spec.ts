import fc from 'fast-check';
import { Prisma } from '@prisma/client';
import {
  calculateBookingTerms,
  centsToDecimal,
  rentalDays,
  toCents,
} from './booking-terms';

const at = (iso: string) => new Date(iso);

describe('booking terms', () => {
  it('converts Decimal prices to integer cents without float drift', () => {
    // 0.1 + 0.2 style values that break with Number() * 100
    expect(toCents(new Prisma.Decimal('19.99'))).toBe(1999);
    expect(toCents(new Prisma.Decimal('0.29'))).toBe(29);
    expect(toCents('1.005')).toBe(101); // half up
    expect(toCents(0)).toBe(0);
  });

  it('rejects negative amounts', () => {
    expect(() => toCents('-1')).toThrow();
  });

  it('bills every started day as a full day', () => {
    expect(rentalDays(at('2026-10-01T10:00Z'), at('2026-10-02T10:00Z'))).toBe(
      1,
    );
    expect(rentalDays(at('2026-10-01T10:00Z'), at('2026-10-02T11:00Z'))).toBe(
      2,
    );
    expect(rentalDays(at('2026-10-01T10:00Z'), at('2026-10-01T11:00Z'))).toBe(
      1,
    );
  });

  it('rejects an empty or inverted range', () => {
    const t = at('2026-10-01T10:00Z');
    expect(() => rentalDays(t, t)).toThrow();
  });

  it('calculates the snapshot from the listing', () => {
    const terms = calculateBookingTerms(
      { pricePerDay: new Prisma.Decimal('49.90'), deposit: '300' },
      at('2026-10-01T10:00Z'),
      at('2026-10-04T10:00Z'),
    );
    expect(terms).toEqual({
      rentalDays: 3,
      pricePerDayCents: 4990,
      totalPriceCents: 14970,
      depositAmountCents: 30000,
    });
  });

  it('always yields integer totals that round-trip through Decimal', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_00 }),
        fc.integer({ min: 1, max: 90 }),
        (priceCents, days) => {
          const start = at('2026-10-01T00:00Z');
          const end = new Date(start.getTime() + days * 24 * 60 * 60 * 1000);
          const terms = calculateBookingTerms(
            { pricePerDay: centsToDecimal(priceCents), deposit: 0 },
            start,
            end,
          );
          return (
            Number.isInteger(terms.totalPriceCents) &&
            terms.totalPriceCents === priceCents * days &&
            toCents(centsToDecimal(terms.totalPriceCents)) ===
              terms.totalPriceCents
          );
        },
      ),
    );
  });
});
