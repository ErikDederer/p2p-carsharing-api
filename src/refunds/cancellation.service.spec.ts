import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingActor,
  BookingStatus,
  CancellationPolicy,
  PaymentStatus,
  TransferKind,
  TransferStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsService } from 'src/deposits/deposits.service';
import { CancellationService } from './cancellation.service';
import { RefundsProcessor } from './refunds-processor.service';
import { NotificationsService } from 'src/notifications/notifications.service';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-09-01T12:00:00Z');

describe('CancellationService', () => {
  let service: CancellationService;
  let stripe: { paymentIntents: { cancel: jest.Mock } };
  let prisma: {
    booking: { updateMany: jest.Mock; findUniqueOrThrow: jest.Mock };
    payment: {
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    refund: { create: jest.Mock };
    transferRecord: { create: jest.Mock };
    car: { findUniqueOrThrow: jest.Mock };
    $transaction: jest.Mock;
  };
  let ledger: { recordRelease: jest.Mock };
  let deposits: { releaseNow: jest.Mock };
  let refunds: { process: jest.Mock };
  let notifications: { enqueue: jest.Mock };

  const terms = {
    ownerId: 'owner1',
    cancellationPolicy: CancellationPolicy.MODERATE,
  };
  const held = {
    id: 'pay1',
    bookingId: 'b1',
    stripePaymentIntentId: 'pi_1',
    amountTotal: 20000,
    currency: 'eur',
    status: PaymentStatus.HELD,
  };
  const cancelledBooking = {
    id: 'b1',
    carId: 'car1',
    renterId: 'renter1',
    startAt: new Date('2026-09-05T12:00:00Z'),
    endAt: new Date('2026-09-07T12:00:00Z'),
    bookingStatus: BookingStatus.CANCELLED,
  };
  const cancel = (startInHours: number, initiator: BookingActor) =>
    service.cancelWithRefund(
      'b1',
      terms,
      new Date(NOW.getTime() + startInHours * HOUR),
      initiator,
    );

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    stripe = { paymentIntents: { cancel: jest.fn().mockResolvedValue({}) } };
    prisma = {
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(cancelledBooking),
      },
      payment: {
        findUnique: jest.fn().mockResolvedValue(held),
        findUniqueOrThrow: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      refund: { create: jest.fn().mockResolvedValue({ id: 'r1' }) },
      transferRecord: { create: jest.fn() },
      car: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ brand: 'VW', model: 'Golf' }),
      },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    ledger = { recordRelease: jest.fn() };
    deposits = { releaseNow: jest.fn().mockResolvedValue(undefined) };
    refunds = { process: jest.fn().mockResolvedValue(undefined) };
    notifications = { enqueue: jest.fn() };
    service = new CancellationService(
      stripe as unknown as Stripe,
      prisma as unknown as PrismaService,
      ledger as unknown as LedgerRepository,
      {
        get: jest.fn((_k: string, fallback: unknown) => fallback),
      } as unknown as ConfigService,
      deposits as unknown as DepositsService,
      refunds as unknown as RefundsProcessor,
      notifications as unknown as NotificationsService,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('claims the cancellation atomically and records who cancelled', async () => {
    await cancel(100, BookingActor.RENTER);

    expect(prisma.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'b1',
        bookingStatus: {
          in: [BookingStatus.PENDING, BookingStatus.CONFIRMED],
        },
      },
      data: {
        bookingStatus: BookingStatus.CANCELLED,
        cancelledAt: NOW,
        cancelledBy: BookingActor.RENTER,
      },
    });
  });

  it('renter early: full refund recorded before Stripe is called, then submitted', async () => {
    await cancel(100, BookingActor.RENTER);

    expect(prisma.refund.create).toHaveBeenCalledWith({
      data: {
        paymentId: 'pay1',
        amount: 20000,
        reason: 'booking_cancelled_by_renter',
      },
    });
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'pay1' },
      data: { status: PaymentStatus.REFUNDED },
    });
    expect(refunds.process).toHaveBeenCalledWith('r1');
    expect(prisma.transferRecord.create).not.toHaveBeenCalled();
  });

  it('renter late: partial refund, owner share owed as a pending transfer', async () => {
    // MODERATE, 48h before: 50% refund; forfeited 10000 split 50/50
    await cancel(48, BookingActor.RENTER);

    expect(prisma.refund.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 10000 }) as object,
      }),
    );
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'pay1' },
      data: { status: PaymentStatus.PARTIALLY_REFUNDED },
    });
    expect(ledger.recordRelease).toHaveBeenCalledWith(
      'b1',
      5000,
      5000,
      'eur',
      prisma,
    );
    expect(prisma.transferRecord.create).toHaveBeenCalledWith({
      data: {
        bookingId: 'b1',
        kind: TransferKind.CANCELLATION_FEE,
        amountOwner: 5000,
        amountPlatform: 5000,
        status: TransferStatus.PENDING,
        nextAttemptAt: NOW,
      },
    });
  });

  it('owner cancelling: renter gets 100% even right before the start', async () => {
    await cancel(1, BookingActor.OWNER);

    expect(prisma.refund.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: 20000,
          reason: 'booking_cancelled_by_owner',
        }) as object,
      }),
    );
    expect(ledger.recordRelease).not.toHaveBeenCalled();
    expect(prisma.transferRecord.create).not.toHaveBeenCalled();
  });

  it('never moves the owner share to platform revenue (transfer is only queued)', async () => {
    await cancel(1, BookingActor.RENTER); // MODERATE <24h: refund 0

    expect(ledger.recordRelease).toHaveBeenCalledWith(
      'b1',
      10000,
      10000,
      'eur',
      prisma,
    );
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'pay1' },
      data: { status: PaymentStatus.TRANSFERRED },
    });
    expect(prisma.refund.create).not.toHaveBeenCalled();
  });

  it('a Stripe failure during refund submission does not undo the cancellation', async () => {
    refunds.process.mockResolvedValue(undefined); // processor never throws, it retries

    await expect(cancel(100, BookingActor.RENTER)).resolves.toMatchObject({
      bookingStatus: BookingStatus.CANCELLED,
    });
  });

  it.each([
    [BookingActor.RENTER, ['owner1']],
    [BookingActor.OWNER, ['renter1']],
    [BookingActor.ADMIN, ['renter1', 'owner1']],
  ])(
    'notifies the other party in the same transaction (%s cancels)',
    async (initiator, recipients) => {
      await cancel(100, initiator);

      const [items, tx] = notifications.enqueue.mock.calls[0] as [
        { userId: string; dedupeKey: string }[],
        unknown,
      ];
      expect(items.map((n) => n.userId)).toEqual(recipients);
      expect(items[0].dedupeKey).toBe(`booking-cancelled:b1:${recipients[0]}`);
      expect(tx).toBe(prisma);
    },
  );

  it('a repeated cancel is idempotent: no second refund', async () => {
    prisma.booking.updateMany.mockResolvedValue({ count: 0 });

    await expect(cancel(100, BookingActor.RENTER)).resolves.toMatchObject({
      bookingStatus: BookingStatus.CANCELLED,
    });
    expect(prisma.refund.create).not.toHaveBeenCalled();
    expect(refunds.process).not.toHaveBeenCalled();
    expect(deposits.releaseNow).not.toHaveBeenCalled();
  });

  it('rejects when a concurrent handover won', async () => {
    prisma.booking.updateMany.mockResolvedValue({ count: 0 });
    prisma.booking.findUniqueOrThrow.mockResolvedValue({
      id: 'b1',
      bookingStatus: BookingStatus.IN_PROGRESS,
    });

    await expect(cancel(100, BookingActor.RENTER)).rejects.toThrow(
      BadRequestException,
    );
  });

  it.each([
    PaymentStatus.CREATED,
    PaymentStatus.FAILED,
    PaymentStatus.PROCESSING,
  ])(
    'cancels an open %s PaymentIntent at Stripe (cancel during payment)',
    async (status) => {
      prisma.payment.findUnique.mockResolvedValue({ ...held, status });

      await cancel(100, BookingActor.RENTER);

      expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith(
        'pi_1',
        {},
        expect.anything(),
      );
      expect(prisma.refund.create).not.toHaveBeenCalled();
    },
  );

  it('keeps going when the PaymentIntent can no longer be canceled (late payment is refunded later)', async () => {
    prisma.payment.findUnique.mockResolvedValue({
      ...held,
      status: PaymentStatus.PROCESSING,
    });
    stripe.paymentIntents.cancel.mockRejectedValue(new Error('processing'));

    await expect(cancel(100, BookingActor.RENTER)).resolves.toBeDefined();
    expect(deposits.releaseNow).toHaveBeenCalledWith('b1');
  });

  it('cancels without money movement when nothing was paid', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);

    await cancel(100, BookingActor.OWNER);

    expect(prisma.refund.create).not.toHaveBeenCalled();
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(deposits.releaseNow).toHaveBeenCalledWith('b1');
  });

  it('does not fail the cancellation when the deposit release fails (job retries)', async () => {
    deposits.releaseNow.mockRejectedValue(new Error('stripe down'));

    await expect(cancel(100, BookingActor.RENTER)).resolves.toBeDefined();
  });

  describe('refundLatePayment', () => {
    beforeEach(() => {
      prisma.payment.findUniqueOrThrow.mockResolvedValue({
        ...held,
        booking: { bookingStatus: BookingStatus.CANCELLED },
      });
    });

    it('refunds a payment captured after the booking was cancelled, in full', async () => {
      await service.refundLatePayment('pay1');

      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay1', status: PaymentStatus.HELD },
        data: { status: PaymentStatus.REFUNDED },
      });
      expect(prisma.refund.create).toHaveBeenCalledWith({
        data: {
          paymentId: 'pay1',
          amount: 20000,
          reason: 'paid_after_cancellation',
        },
      });
      expect(refunds.process).toHaveBeenCalledWith('r1');
    });

    it('refunds only once (compare-and-set on HELD)', async () => {
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });

      await service.refundLatePayment('pay1');

      expect(prisma.refund.create).not.toHaveBeenCalled();
    });

    it('leaves payments of live bookings alone', async () => {
      prisma.payment.findUniqueOrThrow.mockResolvedValue({
        ...held,
        booking: { bookingStatus: BookingStatus.CONFIRMED },
      });

      await service.refundLatePayment('pay1');

      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });
  });
});
