import { DepositHoldStrategy } from '@prisma/client';

// Stripe's extended authorization tops out at ~29 days 18 hours (Visa) to
// 30 days (Mastercard/Amex/Discover) for a manual-capture PaymentIntent —
// see docs.stripe.com/payments/extended-authorization. A hold can't be
// relied on beyond that window, and Amex specifically requires capturing
// no later than the end of the rental period regardless of the nominal
// window.
//
// CONFIRMED LIVE (test mode, 2026-08): extended authorization requires the
// account to be on Stripe's IC+ pricing. Without it, `confirm` returns a
// hard `invalid_request_error` ("not eligible for the requested card
// features") — `request_extended_authorization: if_available` does NOT
// degrade gracefully despite the "if_available" naming; the platform's
// Stripe account must have IC+ enabled (contact Stripe support) before
// this code can safely request it. See
// DepositsService.isExtendedAuthEnabled() — governed by
// STRIPE_EXTENDED_AUTH_ENABLED, default false.
//
// The hold has to survive from *now* (checkout time) until the deposit
// would normally be resolved — the same point the main payment's payout
// hold ends: booking.endAt + PAYOUT_HOLD_HOURS. If that span exceeds
// `maxHoldDays` (DEPOSIT_MAX_HOLD_DAYS when extended auth is enabled, a
// much tighter default under the standard ~7-day window otherwise — see
// DepositsService), fall back to charging the deposit immediately and
// refunding it in full if unused, instead of an authorization hold.
export function decideDepositHoldStrategy(
  now: Date,
  bookingEndAt: Date,
  payoutHoldHours: number,
  maxHoldDays: number,
): DepositHoldStrategy {
  const resolvesAt = new Date(
    bookingEndAt.getTime() + payoutHoldHours * 60 * 60 * 1000,
  );
  const holdDays =
    (resolvesAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000);

  return holdDays > maxHoldDays
    ? DepositHoldStrategy.CHARGE_AND_REFUND
    : DepositHoldStrategy.AUTH_HOLD;
}
