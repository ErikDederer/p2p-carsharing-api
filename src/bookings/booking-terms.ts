import { Prisma } from '@prisma/client';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface BookingTerms {
  rentalDays: number;
  pricePerDayCents: number;
  totalPriceCents: number;
  depositAmountCents: number;
}

// Car.pricePerDay / Car.deposit are Decimal major units (e.g. 49.90 EUR).
// Converted once, here, to integer cents — rounding half up — and every
// later calculation works on integers only. Never goes through a JS float.
export function toCents(amount: Prisma.Decimal | string | number): number {
  const cents = new Prisma.Decimal(amount)
    .mul(100)
    .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
  if (cents.isNegative()) {
    throw new Error('Amount must not be negative');
  }
  return cents.toNumber();
}

export function centsToDecimal(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(cents).div(100);
}

// Every started 24h block is billed as a full day (a 25h rental is 2 days).
export function rentalDays(startAt: Date, endAt: Date): number {
  const ms = endAt.getTime() - startAt.getTime();
  if (ms <= 0) throw new Error('endAt must be after startAt');
  return Math.ceil(ms / DAY_MS);
}

export function calculateBookingTerms(
  car: {
    pricePerDay: Prisma.Decimal | string | number;
    deposit: Prisma.Decimal | string | number;
  },
  startAt: Date,
  endAt: Date,
): BookingTerms {
  const days = rentalDays(startAt, endAt);
  const pricePerDayCents = toCents(car.pricePerDay);
  return {
    rentalDays: days,
    pricePerDayCents,
    totalPriceCents: pricePerDayCents * days,
    depositAmountCents: toCents(car.deposit),
  };
}
