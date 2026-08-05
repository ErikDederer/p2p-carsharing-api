import { DepositHoldStrategy } from '@prisma/client';

// Stripe's extended authorization tops out at ~29 days 18 hours (Visa) to
// 30 days (Mastercard/Amex/Discover) for a manual-capture PaymentIntent —
// see docs.stripe.com/payments/extended-authorization. A hold can't be
// relied on beyond that window, and Amex specifically requires capturing
// no later than the end of the rental period regardless of the nominal
// window. DEPOSIT_MAX_HOLD_DAYS (default 25) keeps a safety margin under
// the tightest (Visa) limit.
//
// The hold has to survive from *now* (checkout time) until the deposit
// would normally be resolved — the same point the main payment's payout
// hold ends: booking.endAt + PAYOUT_HOLD_HOURS. If that span exceeds the
// configured maximum, fall back to charging the deposit immediately and
// refunding it in full if unused, instead of an authorization hold.
export function decideDepositHoldStrategy(
  now: Date,
  bookingEndAt: Date,
  payoutHoldHours: number,
  depositMaxHoldDays: number,
): DepositHoldStrategy {
  const resolvesAt = new Date(
    bookingEndAt.getTime() + payoutHoldHours * 60 * 60 * 1000,
  );
  const holdDays =
    (resolvesAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000);

  return holdDays > depositMaxHoldDays
    ? DepositHoldStrategy.CHARGE_AND_REFUND
    : DepositHoldStrategy.AUTH_HOLD;
}
