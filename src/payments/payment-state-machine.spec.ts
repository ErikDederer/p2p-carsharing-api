import { PaymentStatus } from '@prisma/client';
import { resolvePaymentTransition } from './payment-state-machine';

describe('resolvePaymentTransition', () => {
  it('applies CREATED -> HELD', () => {
    const result = resolvePaymentTransition(
      PaymentStatus.CREATED,
      PaymentStatus.HELD,
    );
    expect(result).toEqual({ apply: true, nextStatus: PaymentStatus.HELD });
  });

  it('applies PROCESSING -> FAILED', () => {
    const result = resolvePaymentTransition(
      PaymentStatus.PROCESSING,
      PaymentStatus.FAILED,
    );
    expect(result).toEqual({ apply: true, nextStatus: PaymentStatus.FAILED });
  });

  it('treats a redelivered event that matches the current state as a no-op', () => {
    const result = resolvePaymentTransition(
      PaymentStatus.HELD,
      PaymentStatus.HELD,
    );
    expect(result.apply).toBe(false);
  });

  it('refuses to move a terminal HELD payment to FAILED on an out-of-order webhook', () => {
    const result = resolvePaymentTransition(
      PaymentStatus.HELD,
      PaymentStatus.FAILED,
    );
    expect(result.apply).toBe(false);
  });

  it('refuses to move a terminal TRANSFERRED payment anywhere else', () => {
    const result = resolvePaymentTransition(
      PaymentStatus.TRANSFERRED,
      PaymentStatus.CANCELED,
    );
    expect(result.apply).toBe(false);
  });

  it('refuses FAILED/CANCELED targets from a state that never authorized the intent', () => {
    const result = resolvePaymentTransition(
      PaymentStatus.REFUNDED,
      PaymentStatus.FAILED,
    );
    expect(result.apply).toBe(false);
  });
});
