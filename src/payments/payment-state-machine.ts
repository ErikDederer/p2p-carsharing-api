import { PaymentStatus } from '@prisma/client';

// Once a payment is in one of these, it must never move backwards — Stripe
// does not guarantee webhook delivery order, so an out-of-order
// `payment_intent.payment_failed` arriving after `succeeded` must be ignored
// rather than corrupt an already-settled payment.
const TERMINAL_SUCCESS: PaymentStatus[] = [
  PaymentStatus.HELD,
  PaymentStatus.RELEASING,
  PaymentStatus.TRANSFERRED,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];

const RETRYABLE: PaymentStatus[] = [
  PaymentStatus.CREATED,
  PaymentStatus.PROCESSING,
];

export type PaymentTransitionResult =
  | { apply: true; nextStatus: PaymentStatus }
  | { apply: false; reason: string };

// Pure decision function — no I/O — so every transition rule is unit
// testable without a database or a webhook payload.
export function resolvePaymentTransition(
  current: PaymentStatus,
  target: PaymentStatus,
): PaymentTransitionResult {
  if (current === target) {
    return {
      apply: false,
      reason: 'no-op: already in target state (duplicate webhook delivery)',
    };
  }

  if (TERMINAL_SUCCESS.includes(current)) {
    return {
      apply: false,
      reason: `ignored: payment already in terminal state ${current}, refusing to move to ${target}`,
    };
  }

  if (
    (target === PaymentStatus.FAILED || target === PaymentStatus.CANCELED) &&
    !RETRYABLE.includes(current)
  ) {
    return {
      apply: false,
      reason: `ignored: cannot move ${current} -> ${target}`,
    };
  }

  return { apply: true, nextStatus: target };
}
