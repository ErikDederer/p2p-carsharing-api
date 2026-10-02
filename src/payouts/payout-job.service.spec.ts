import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PaymentStatus, TransferKind, TransferStatus } from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { PayoutJobService } from './payout-job.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { ALREADY_CLAIMED, PayoutsRepository } from './payouts.repository';

describe('PayoutJobService', () => {
  const now = new Date('2026-09-01T12:00:00Z');
  let service: PayoutJobService;
  let stripe: {
    paymentIntents: { retrieve: jest.Mock };
    transfers: { create: jest.Mock; list: jest.Mock };
  };
  let repo: {
    findDuePayments: jest.Mock;
    findDueTransfers: jest.Mock;
    claimNew: jest.Mock;
    claimRetry: jest.Mock;
    markFailed: jest.Mock;
  };
  let prisma: {
    stripeAccount: { findUnique: jest.Mock };
    transferRecord: { update: jest.Mock };
    payment: { update: jest.Mock };
    $transaction: jest.Mock;
  };
  let ledger: { recordRelease: jest.Mock };

  const payment = {
    id: 'pay1',
    bookingId: 'b1',
    stripePaymentIntentId: 'pi_1',
    ownerAmount: 11250,
    platformFeeAmount: 3750,
    currency: 'eur',
    status: PaymentStatus.HELD,
  };
  const record = (patch: object = {}) => ({
    id: 't1',
    bookingId: 'b1',
    kind: TransferKind.RENTAL_PAYOUT,
    amountOwner: 11250,
    amountPlatform: 3750,
    status: TransferStatus.PROCESSING,
    attempts: 1,
    booking: { id: 'b1', car: { ownerId: 'owner1' }, payment },
    ...patch,
  });

  beforeEach(() => {
    stripe = {
      paymentIntents: {
        retrieve: jest.fn().mockResolvedValue({ latest_charge: 'ch_1' }),
      },
      transfers: {
        create: jest.fn().mockResolvedValue({ id: 'tr_1' }),
        list: jest.fn().mockResolvedValue({ data: [] }),
      },
    };
    repo = {
      findDuePayments: jest.fn().mockResolvedValue([]),
      findDueTransfers: jest.fn().mockResolvedValue([]),
      claimNew: jest.fn(),
      claimRetry: jest.fn().mockResolvedValue(true),
      markFailed: jest.fn().mockResolvedValue({}),
    };
    prisma = {
      stripeAccount: {
        findUnique: jest.fn().mockResolvedValue({
          stripeAccountId: 'acct_1',
          transfersActive: true,
        }),
      },
      transferRecord: { update: jest.fn() },
      payment: { update: jest.fn() },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    ledger = { recordRelease: jest.fn() };
    service = new PayoutJobService(
      stripe as unknown as Stripe,
      repo as unknown as PayoutsRepository,
      ledger as unknown as LedgerRepository,
      prisma as unknown as PrismaService,
      {
        get: jest.fn((_k: string, fallback: unknown) => fallback),
      } as unknown as ConfigService,
      {} as SchedulerRegistry,
      {
        enqueue: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
    );
  });

  it('pays out a due rental exactly once and books it', async () => {
    repo.findDuePayments.mockResolvedValue([payment]);
    repo.claimNew.mockResolvedValue(record());

    await service.run(now);

    expect(stripe.transfers.create).toHaveBeenCalledWith(
      {
        amount: 11250,
        currency: 'eur',
        destination: 'acct_1',
        source_transaction: 'ch_1',
        transfer_group: 'b1',
        metadata: { transferRecordId: 't1', kind: TransferKind.RENTAL_PAYOUT },
      },
      { idempotencyKey: 'payouts:transfer:b1' },
    );
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'pay1' },
      data: {
        status: PaymentStatus.TRANSFERRED,
        releasedAt: expect.any(Date) as Date,
      },
    });
    expect(ledger.recordRelease).toHaveBeenCalledWith(
      'b1',
      11250,
      3750,
      'eur',
      prisma,
    );
  });

  it('skips a payout another run already claimed', async () => {
    repo.findDuePayments.mockResolvedValue([payment]);
    repo.claimNew.mockResolvedValue(ALREADY_CLAIMED);

    await service.run(now);

    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it('pays the owner a cancellation-fee share without touching payment or ledger again', async () => {
    repo.findDueTransfers.mockResolvedValue([
      record({
        kind: TransferKind.CANCELLATION_FEE,
        status: TransferStatus.PENDING,
        attempts: 0,
        amountOwner: 5000,
        booking: {
          id: 'b1',
          car: { ownerId: 'owner1' },
          payment: { ...payment, status: PaymentStatus.PARTIALLY_REFUNDED },
        },
      }),
    ]);

    await service.run(now);

    expect(stripe.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 5000 }),
      { idempotencyKey: 'cancellation-fee:transfer:b1' },
    );
    expect(prisma.payment.update).not.toHaveBeenCalled();
    expect(ledger.recordRelease).not.toHaveBeenCalled();
  });

  it('keeps the debt and schedules a retry when the owner cannot receive transfers', async () => {
    repo.findDueTransfers.mockResolvedValue([
      record({ status: TransferStatus.FAILED }),
    ]);
    prisma.stripeAccount.findUnique.mockResolvedValue({
      transfersActive: false,
    });

    await service.run(now);

    expect(stripe.transfers.create).not.toHaveBeenCalled();
    expect(repo.markFailed).toHaveBeenCalledWith(
      't1',
      2,
      5,
      expect.stringMatching(/transfers capability/) as string,
      new Date(now.getTime() + 4 * 60 * 1000),
    );
  });

  it('pauses a rental payout that was put on hold meanwhile', async () => {
    repo.findDueTransfers.mockResolvedValue([
      record({
        status: TransferStatus.FAILED,
        booking: {
          id: 'b1',
          car: { ownerId: 'owner1' },
          payment: { ...payment, status: PaymentStatus.ON_HOLD },
        },
      }),
    ]);

    await service.run(now);

    expect(stripe.transfers.create).not.toHaveBeenCalled();
    expect(repo.markFailed).toHaveBeenCalled();
  });

  it('recovers a transfer stuck in PROCESSING by finding the one Stripe already made', async () => {
    repo.findDueTransfers.mockResolvedValue([record()]);
    stripe.transfers.list.mockResolvedValue({
      data: [
        {
          id: 'tr_done',
          amount: 11250,
          reversed: false,
          metadata: { transferRecordId: 't1' },
        },
      ],
    });

    await service.run(now);

    expect(stripe.transfers.create).not.toHaveBeenCalled();
    expect(prisma.transferRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: TransferStatus.SUCCEEDED,
          stripeTransferId: 'tr_done',
        }) as object,
      }),
    );
  });

  it('re-creates a stuck transfer that never reached Stripe', async () => {
    repo.findDueTransfers.mockResolvedValue([record()]);

    await service.run(now);

    expect(stripe.transfers.list).toHaveBeenCalledWith({
      transfer_group: 'b1',
      limit: 10,
    });
    expect(stripe.transfers.create).toHaveBeenCalledTimes(1);
  });

  it('does not retry a transfer another run re-claimed', async () => {
    repo.findDueTransfers.mockResolvedValue([
      record({ status: TransferStatus.FAILED }),
    ]);
    repo.claimRetry.mockResolvedValue(false);

    await service.run(now);

    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it('isolates failures: one failing transfer does not stop the next', async () => {
    repo.findDueTransfers.mockResolvedValue([
      record({ id: 'bad', status: TransferStatus.FAILED }),
      record({ id: 'good', bookingId: 'b2', status: TransferStatus.FAILED }),
    ]);
    stripe.transfers.create
      .mockRejectedValueOnce(new Error('stripe down'))
      .mockResolvedValueOnce({ id: 'tr_2' });

    await service.run(now);

    expect(repo.markFailed).toHaveBeenCalledWith(
      'bad',
      expect.any(Number),
      5,
      'stripe down',
      expect.any(Date),
    );
    expect(prisma.transferRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'good' } }),
    );
  });
});
