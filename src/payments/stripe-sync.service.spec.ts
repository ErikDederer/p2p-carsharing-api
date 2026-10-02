import {
  BookingStatus,
  DepositHoldStrategy,
  DepositStatus,
  PaymentStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { StripeSyncService } from './stripe-sync.service';
import { PermanentWebhookError } from './webhook-errors';
import { CancellationService } from 'src/refunds/cancellation.service';
import { NotificationsService } from 'src/notifications/notifications.service';

describe('StripeSyncService', () => {
  let service: StripeSyncService;
  let stripe: {
    paymentIntents: { retrieve: jest.Mock };
    refunds: { retrieve: jest.Mock };
    disputes: { retrieve: jest.Mock };
    accounts: { retrieve: jest.Mock };
  };
  let prisma: {
    payment: {
      findUnique: jest.Mock;
      updateMany: jest.Mock;
      update: jest.Mock;
    };
    deposit: { findUnique: jest.Mock; updateMany: jest.Mock };
    depositAction: { create: jest.Mock };
    booking: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock };
    refund: { findUnique: jest.Mock; updateMany: jest.Mock };
    stripeAccount: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let ledger: {
    recordCapture: jest.Mock;
    recordRefundReversal: jest.Mock;
    recordDepositHeld: jest.Mock;
  };

  const payment = {
    id: 'pay1',
    bookingId: 'b1',
    stripePaymentIntentId: 'pi_1',
    amountTotal: 15000,
    currency: 'eur',
    status: PaymentStatus.CREATED,
    disputedAt: null,
  };
  const intent = (patch: Partial<Stripe.PaymentIntent> = {}) =>
    ({
      id: 'pi_1',
      amount: 15000,
      currency: 'eur',
      status: 'succeeded',
      metadata: { bookingId: 'b1' },
      last_payment_error: null,
      ...patch,
    }) as unknown as Stripe.PaymentIntent;

  let cancellation: { refundLatePayment: jest.Mock };
  let notifications: { enqueue: jest.Mock };

  beforeEach(() => {
    cancellation = { refundLatePayment: jest.fn() };
    notifications = { enqueue: jest.fn() };
    stripe = {
      paymentIntents: { retrieve: jest.fn().mockResolvedValue(intent()) },
      refunds: { retrieve: jest.fn() },
      disputes: { retrieve: jest.fn() },
      accounts: { retrieve: jest.fn() },
    };
    prisma = {
      payment: {
        findUnique: jest.fn().mockResolvedValue(payment),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
      },
      deposit: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      depositAction: { create: jest.fn() },
      booking: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          bookingStatus: BookingStatus.CONFIRMED,
          renterId: 'renter1',
          startAt: new Date('2026-09-05T12:00:00Z'),
          endAt: new Date('2026-09-07T12:00:00Z'),
          car: { ownerId: 'owner1', brand: 'VW', model: 'Golf' },
        }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ bookingStatus: BookingStatus.CONFIRMED }),
      },
      refund: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      stripeAccount: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    ledger = {
      recordCapture: jest.fn(),
      recordRefundReversal: jest.fn(),
      recordDepositHeld: jest.fn(),
    };
    service = new StripeSyncService(
      stripe as unknown as Stripe,
      prisma as unknown as PrismaService,
      ledger as unknown as LedgerRepository,
      cancellation as unknown as CancellationService,
      notifications as unknown as NotificationsService,
    );
  });

  describe('rental PaymentIntent', () => {
    it('moves to HELD and records the capture once, in the same transaction', async () => {
      await service.syncPaymentIntent('pi_1');

      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay1', status: PaymentStatus.CREATED },
        data: {
          status: PaymentStatus.HELD,
          capturedAt: expect.any(Date) as Date,
        },
      });
      expect(ledger.recordCapture).toHaveBeenCalledWith(
        'pay1',
        15000,
        'eur',
        prisma,
      );
    });

    it('reads the current object from Stripe, not the event snapshot (out-of-order safe)', async () => {
      // A late "payment_failed" event arrives, but the intent has since
      // succeeded — the current state wins.
      await service.syncPaymentIntent('pi_1');

      expect(stripe.paymentIntents.retrieve).toHaveBeenCalledWith('pi_1', {
        expand: ['latest_charge'],
      });
      expect(prisma.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: PaymentStatus.HELD,
          }) as object,
        }),
      );
    });

    it('notifies renter and owner of the payment in the capture transaction', async () => {
      await service.syncPaymentIntent('pi_1');

      const [items, tx] = notifications.enqueue.mock.calls[0] as [
        { userId: string; type: string }[],
        unknown,
      ];
      expect(items.map((n) => [n.userId, n.type])).toEqual([
        ['renter1', 'BOOKING_PAID'],
        ['owner1', 'BOOKING_PAID'],
      ]);
      expect(tx).toBe(prisma);
    });

    it('refunds a payment that lands after the booking was cancelled', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        bookingStatus: BookingStatus.CANCELLED,
      });

      await service.syncPaymentIntent('pi_1');

      expect(ledger.recordCapture).toHaveBeenCalled();
      expect(cancellation.refundLatePayment).toHaveBeenCalledWith('pay1');
    });

    it('does not refund a payment for a live booking', async () => {
      await service.syncPaymentIntent('pi_1');

      expect(cancellation.refundLatePayment).not.toHaveBeenCalled();
    });

    it('never moves a settled payment backwards', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        ...payment,
        status: PaymentStatus.HELD,
      });
      stripe.paymentIntents.retrieve.mockResolvedValue(
        intent({ status: 'canceled' }),
      );

      await service.syncPaymentIntent('pi_1');

      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
      expect(ledger.recordCapture).not.toHaveBeenCalled();
    });

    it('is a no-op on a duplicate (already HELD)', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        ...payment,
        status: PaymentStatus.HELD,
      });

      await service.syncPaymentIntent('pi_1');

      expect(ledger.recordCapture).not.toHaveBeenCalled();
    });

    it('retries instead of double-writing when a concurrent sync won the race', async () => {
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.syncPaymentIntent('pi_1')).rejects.toThrow(
        /changed concurrently/,
      );
      expect(ledger.recordCapture).not.toHaveBeenCalled();
    });

    it('maps a failed attempt to FAILED and processing to PROCESSING', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValueOnce(
        intent({
          status: 'requires_payment_method',
          last_payment_error: { code: 'card_declined' } as never,
        }),
      );
      await service.syncPaymentIntent('pi_1');
      expect(prisma.payment.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: { status: PaymentStatus.FAILED } }),
      );

      stripe.paymentIntents.retrieve.mockResolvedValueOnce(
        intent({ status: 'processing' }),
      );
      await service.syncPaymentIntent('pi_1');
      expect(prisma.payment.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: { status: PaymentStatus.PROCESSING } }),
      );
    });

    it('asks for a retry when the webhook arrives before the Payment row exists', async () => {
      prisma.payment.findUnique
        .mockResolvedValueOnce(null) // by PaymentIntent id
        .mockResolvedValueOnce(null); // by booking id

      await expect(service.syncPaymentIntent('pi_1')).rejects.toThrow(
        /No Payment row yet/,
      );
      await expect(
        service.syncPaymentIntent('pi_1').catch((e: unknown) => e),
      ).resolves.not.toBeInstanceOf(PermanentWebhookError);
    });

    it('ignores a stale event of a replaced, canceled PaymentIntent', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue(
        intent({ id: 'pi_old', status: 'canceled' }),
      );
      prisma.payment.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...payment, stripePaymentIntentId: 'pi_new' });

      await service.syncPaymentIntent('pi_old');

      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('escalates money captured on a replaced PaymentIntent', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue(
        intent({ id: 'pi_old', status: 'succeeded' }),
      );
      prisma.payment.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...payment, stripePaymentIntentId: 'pi_new' });

      await expect(service.syncPaymentIntent('pi_old')).rejects.toBeInstanceOf(
        PermanentWebhookError,
      );
    });

    it.each([
      ['amount', { amount: 1 }],
      ['currency', { currency: 'usd' }],
      ['booking', { metadata: { bookingId: 'other' } }],
    ])('rejects a %s mismatch permanently', async (_label, patch) => {
      stripe.paymentIntents.retrieve.mockResolvedValue(intent(patch));

      await expect(service.syncPaymentIntent('pi_1')).rejects.toBeInstanceOf(
        PermanentWebhookError,
      );
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('ignores PaymentIntents that are not ours', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue(
        intent({ metadata: {} }),
      );
      prisma.payment.findUnique.mockResolvedValue(null);

      await expect(service.syncPaymentIntent('pi_x')).resolves.toBeUndefined();
    });
  });

  describe('deposit PaymentIntent', () => {
    const deposit = (patch: object = {}) => ({
      id: 'dep1',
      bookingId: 'b1',
      stripePaymentIntentId: 'pi_dep',
      amount: 30000,
      status: DepositStatus.PENDING,
      holdStrategy: DepositHoldStrategy.AUTH_HOLD,
      lockedUntil: null,
      ...patch,
    });
    const depositIntent = (patch: object = {}) =>
      intent({
        id: 'pi_dep',
        amount: 30000,
        status: 'requires_capture',
        metadata: { bookingId: 'b1', kind: 'deposit' },
        latest_charge: {
          payment_method_details: { card: { capture_before: 1_790_000_000 } },
        } as never,
        ...patch,
      });

    beforeEach(() => {
      prisma.deposit.findUnique.mockResolvedValue(deposit());
      stripe.paymentIntents.retrieve.mockResolvedValue(depositIntent());
    });

    it('marks AUTHORIZED only once Stripe confirms the hold, with its real expiry', async () => {
      await service.syncPaymentIntent('pi_dep');

      expect(prisma.deposit.updateMany).toHaveBeenCalledWith({
        where: { id: 'dep1', status: DepositStatus.PENDING },
        data: {
          status: DepositStatus.AUTHORIZED,
          authorizationExpiresAt: new Date(1_790_000_000 * 1000),
        },
      });
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('marks a charged CHARGE_AND_REFUND deposit CHARGED and books it', async () => {
      prisma.deposit.findUnique.mockResolvedValue(
        deposit({ holdStrategy: DepositHoldStrategy.CHARGE_AND_REFUND }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue(
        depositIntent({ status: 'succeeded' }),
      );

      await service.syncPaymentIntent('pi_dep');

      expect(prisma.deposit.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: DepositStatus.CHARGED } }),
      );
      expect(ledger.recordDepositHeld).toHaveBeenCalledWith(
        'dep1',
        30000,
        'eur',
        prisma,
      );
    });

    it('marks a declined card FAILED (renter can retry)', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue(
        depositIntent({
          status: 'requires_payment_method',
          last_payment_error: { code: 'card_declined' } as never,
        }),
      );

      await service.syncPaymentIntent('pi_dep');

      expect(prisma.deposit.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: DepositStatus.FAILED } }),
      );
    });

    it('marks a hold that disappeared without our release EXPIRED', async () => {
      prisma.deposit.findUnique.mockResolvedValue(
        deposit({ status: DepositStatus.AUTHORIZED }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue(
        depositIntent({ status: 'canceled' }),
      );

      await service.syncPaymentIntent('pi_dep');

      expect(prisma.deposit.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: DepositStatus.EXPIRED } }),
      );
    });

    it('never overwrites a deposit we released ourselves', async () => {
      prisma.deposit.findUnique.mockResolvedValue(
        deposit({ status: DepositStatus.RELEASED }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue(
        depositIntent({ status: 'canceled' }),
      );

      await service.syncPaymentIntent('pi_dep');

      expect(prisma.deposit.updateMany).not.toHaveBeenCalled();
    });

    it('retries while a release/capture holds the deposit lock', async () => {
      prisma.deposit.findUnique.mockResolvedValue(
        deposit({
          status: DepositStatus.AUTHORIZED,
          lockedUntil: new Date(Date.now() + 60_000),
        }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue(
        depositIntent({ status: 'canceled' }),
      );

      await expect(service.syncPaymentIntent('pi_dep')).rejects.toThrow(
        /locked/,
      );
    });

    it('re-opens the release when a deposit refund failed', async () => {
      prisma.refund.findUnique.mockResolvedValue(null);
      stripe.refunds.retrieve.mockResolvedValue({
        id: 're_dep',
        status: 'failed',
        payment_intent: 'pi_dep',
        currency: 'eur',
        failure_reason: 'expired_or_canceled_card',
      });
      prisma.deposit.findUnique.mockResolvedValue(
        deposit({ status: DepositStatus.REFUNDED }),
      );
      prisma.deposit.updateMany.mockResolvedValue({ count: 1 });

      await service.syncRefund('re_dep');

      expect(prisma.deposit.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'dep1', status: DepositStatus.REFUNDED },
          data: expect.objectContaining({
            status: DepositStatus.CHARGED,
          }) as object,
        }),
      );
      expect(ledger.recordDepositHeld).toHaveBeenCalled();
    });
  });

  describe('refunds', () => {
    const local = {
      id: 'r1',
      stripeRefundId: 're_1',
      amount: 5000,
      status: 'pending',
      payment: { currency: 'eur', booking: { renterId: 'renter1' } },
    };

    beforeEach(() => prisma.refund.findUnique.mockResolvedValue(local));

    it('updates the status from Stripe (accepted != completed)', async () => {
      stripe.refunds.retrieve.mockResolvedValue({ status: 'succeeded' });

      await service.syncRefund('re_1');

      expect(prisma.refund.updateMany).toHaveBeenCalledWith({
        where: { id: 'r1', status: 'pending' },
        data: { status: 'succeeded' },
      });
      expect(ledger.recordRefundReversal).not.toHaveBeenCalled();
    });

    it('tells the renter once the refund really succeeded', async () => {
      stripe.refunds.retrieve.mockResolvedValue({ status: 'succeeded' });

      await service.syncRefund('re_1');

      expect(notifications.enqueue).toHaveBeenCalledWith(
        {
          userId: 'renter1',
          type: 'REFUND_SUCCEEDED',
          dedupeKey: 'refund-succeeded:r1',
          payload: { amountCents: 5000 },
        },
        prisma,
      );
    });

    it('reverses the ledger entry when the refund failed', async () => {
      stripe.refunds.retrieve.mockResolvedValue({
        status: 'failed',
        failure_reason: 'expired_or_canceled_card',
      });

      await service.syncRefund('re_1');

      expect(ledger.recordRefundReversal).toHaveBeenCalledWith(
        'r1',
        5000,
        'eur',
        prisma,
      );
    });

    it('reverses only once even if the failure is reported again', async () => {
      prisma.refund.findUnique.mockResolvedValue({
        ...local,
        status: 'failed',
      });
      stripe.refunds.retrieve.mockResolvedValue({ status: 'failed' });

      await service.syncRefund('re_1');

      expect(ledger.recordRefundReversal).not.toHaveBeenCalled();
    });

    it('retries when the local Refund row is not written yet', async () => {
      prisma.refund.findUnique.mockResolvedValue(null);
      stripe.refunds.retrieve.mockResolvedValue({ status: 'pending' });

      await expect(service.syncRefund('re_1')).rejects.toThrow(
        /No local Refund row/,
      );
    });
  });

  describe('disputes', () => {
    beforeEach(() => {
      stripe.disputes.retrieve.mockResolvedValue({
        id: 'dp_1',
        status: 'needs_response',
        payment_intent: 'pi_1',
        created: 1_790_000_000,
      });
    });

    it('records the dispute and freezes a not-yet-paid-out payout', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        ...payment,
        status: PaymentStatus.HELD,
      });

      await service.syncDispute('dp_1');

      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay1' },
        data: {
          disputeStatus: 'needs_response',
          disputedAt: new Date(1_790_000_000 * 1000),
        },
      });
      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay1', status: PaymentStatus.HELD },
        data: { status: PaymentStatus.ON_HOLD },
      });
    });

    it('does not auto-release the hold when the dispute closes', async () => {
      stripe.disputes.retrieve.mockResolvedValue({
        id: 'dp_1',
        status: 'won',
        payment_intent: 'pi_1',
        created: 1_790_000_000,
      });
      prisma.payment.findUnique.mockResolvedValue({
        ...payment,
        status: PaymentStatus.ON_HOLD,
        disputedAt: new Date(),
      });
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });

      await service.syncDispute('dp_1');

      expect(prisma.payment.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: PaymentStatus.HELD } }),
      );
    });
  });

  describe('Connect accounts', () => {
    it('stores the live transfers capability', async () => {
      stripe.accounts.retrieve.mockResolvedValue({
        charges_enabled: true,
        payouts_enabled: false,
        capabilities: { transfers: 'inactive' },
        requirements: { currently_due: ['individual.verification.document'] },
      });

      await service.syncAccount('acct_1');

      expect(prisma.stripeAccount.updateMany).toHaveBeenCalledWith({
        where: { stripeAccountId: 'acct_1' },
        data: {
          chargesEnabled: true,
          payoutsEnabled: false,
          transfersActive: false,
          requirementsDue: ['individual.verification.document'],
        },
      });
    });
  });
});
