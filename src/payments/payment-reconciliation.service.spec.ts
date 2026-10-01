import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { PaymentReconciliationService } from './payment-reconciliation.service';
import { StripeSyncService } from './stripe-sync.service';

describe('PaymentReconciliationService', () => {
  const now = new Date('2026-08-01T12:00:00Z');
  let service: PaymentReconciliationService;
  let prisma: {
    payment: { findMany: jest.Mock; updateMany: jest.Mock };
    refund: { findMany: jest.Mock };
  };
  let sync: { syncPaymentIntent: jest.Mock; syncRefund: jest.Mock };

  beforeEach(() => {
    prisma = {
      payment: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      refund: { findMany: jest.fn().mockResolvedValue([]) },
    };
    sync = {
      syncPaymentIntent: jest.fn().mockResolvedValue(undefined),
      syncRefund: jest.fn().mockResolvedValue(undefined),
    };
    service = new PaymentReconciliationService(
      prisma as unknown as PrismaService,
      sync as unknown as StripeSyncService,
      { get: jest.fn() } as unknown as ConfigService,
      {} as SchedulerRegistry,
    );
  });

  it('re-syncs unsettled payments older than the webhook window, oldest-checked first', async () => {
    prisma.payment.findMany.mockResolvedValue([
      { id: 'p1', stripePaymentIntentId: 'pi_1' },
    ]);

    await service.run(now);

    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: [PaymentStatus.CREATED, PaymentStatus.PROCESSING] },
          updatedAt: { lte: new Date(now.getTime() - 10 * 60 * 1000) },
        },
        orderBy: [{ lastReconciledAt: { sort: 'asc', nulls: 'first' } }],
      }),
    );
    expect(sync.syncPaymentIntent).toHaveBeenCalledWith('pi_1');
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { lastReconciledAt: now },
    });
  });

  it('still stamps and continues when one sync fails', async () => {
    prisma.payment.findMany.mockResolvedValue([
      { id: 'p1', stripePaymentIntentId: 'pi_1' },
      { id: 'p2', stripePaymentIntentId: 'pi_2' },
    ]);
    sync.syncPaymentIntent.mockRejectedValueOnce(new Error('stripe down'));

    await service.run(now);

    expect(sync.syncPaymentIntent).toHaveBeenCalledWith('pi_2');
    expect(prisma.payment.updateMany).toHaveBeenCalledTimes(2);
  });

  it('re-syncs refunds still pending at Stripe', async () => {
    prisma.refund.findMany.mockResolvedValue([{ stripeRefundId: 're_1' }]);

    await service.run(now);

    expect(sync.syncRefund).toHaveBeenCalledWith('re_1');
  });
});
