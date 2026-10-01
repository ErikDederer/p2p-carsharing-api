import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { RefundsProcessor } from './refunds-processor.service';

describe('RefundsProcessor', () => {
  const now = new Date('2026-09-01T12:00:00Z');
  let processor: RefundsProcessor;
  let stripe: { refunds: { create: jest.Mock; list: jest.Mock } };
  let prisma: {
    refund: {
      updateMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
      findMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let ledger: { recordRefund: jest.Mock; recordRefundReversal: jest.Mock };

  const row = (attempts = 1) => ({
    id: 'r1',
    amount: 5000,
    reason: 'booking_cancelled_by_renter',
    attempts,
    payment: {
      stripePaymentIntentId: 'pi_1',
      bookingId: 'b1',
      currency: 'eur',
    },
  });

  beforeEach(() => {
    stripe = {
      refunds: {
        create: jest.fn().mockResolvedValue({ id: 're_1', status: 'pending' }),
        list: jest.fn().mockResolvedValue({ data: [] }),
      },
    };
    prisma = {
      refund: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(row()),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    ledger = { recordRefund: jest.fn(), recordRefundReversal: jest.fn() };
    processor = new RefundsProcessor(
      stripe as unknown as Stripe,
      prisma as unknown as PrismaService,
      ledger as unknown as LedgerRepository,
      { get: jest.fn() } as unknown as ConfigService,
      {} as SchedulerRegistry,
    );
  });

  it('submits with an idempotency key from the row id and stores Stripe status (pending != done)', async () => {
    await processor.process('r1', now);

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      {
        payment_intent: 'pi_1',
        amount: 5000,
        metadata: {
          refundId: 'r1',
          bookingId: 'b1',
          reason: 'booking_cancelled_by_renter',
        },
      },
      { idempotencyKey: 'refunds:create:r1' },
    );
    expect(prisma.refund.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'r1', status: 'requested' },
      data: {
        stripeRefundId: 're_1',
        status: 'pending',
        lockedUntil: null,
        lastError: null,
        nextAttemptAt: null,
      },
    });
    expect(ledger.recordRefund).toHaveBeenCalledWith('r1', 5000, 'eur', prisma);
  });

  it('does nothing when another worker holds the refund', async () => {
    prisma.refund.updateMany.mockResolvedValueOnce({ count: 0 });

    await processor.process('r1', now);

    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it('keeps the refund requested and schedules a retry when Stripe fails', async () => {
    stripe.refunds.create.mockRejectedValue(new Error('stripe down'));

    await expect(processor.process('r1', now)).resolves.toBeUndefined();

    expect(prisma.refund.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: expect.objectContaining({
        lastError: 'stripe down',
        lockedUntil: null,
      }) as object,
    });
    expect(ledger.recordRefund).not.toHaveBeenCalled();
  });

  it('after a crash, reuses the refund Stripe already created instead of refunding twice', async () => {
    prisma.refund.findUniqueOrThrow.mockResolvedValue(row(2));
    stripe.refunds.list.mockResolvedValue({
      data: [
        {
          id: 're_existing',
          status: 'succeeded',
          metadata: { refundId: 'r1' },
        },
      ],
    });

    await processor.process('r1', now);

    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(prisma.refund.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          stripeRefundId: 're_existing',
          status: 'succeeded',
        }) as object,
      }),
    );
  });

  it('reverses the ledger when Stripe rejects the refund right away', async () => {
    stripe.refunds.create.mockResolvedValue({ id: 're_1', status: 'failed' });

    await processor.process('r1', now);

    expect(ledger.recordRefundReversal).toHaveBeenCalledWith(
      'r1',
      5000,
      'eur',
      prisma,
    );
  });
});
