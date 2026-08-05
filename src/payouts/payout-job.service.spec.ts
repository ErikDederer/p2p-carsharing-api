import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PaymentStatus, TransferStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsService } from 'src/deposits/deposits.service';
import { PayoutJobService } from './payout-job.service';
import { PayoutsRepository, ALREADY_CLAIMED } from './payouts.repository';

describe('PayoutJobService', () => {
  let service: PayoutJobService;
  let stripe: {
    paymentIntents: { retrieve: jest.Mock };
    transfers: { create: jest.Mock };
  };
  let payoutsRepo: {
    findDuePayments: jest.Mock;
    claimNew: jest.Mock;
    claimRetry: jest.Mock;
    markFailed: jest.Mock;
  };
  let ledgerRepo: { recordRelease: jest.Mock };
  let depositsService: { autoRelease: jest.Mock };
  let prisma: {
    stripeAccount: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };

  const basePayment = {
    id: 'payment1',
    bookingId: 'booking1',
    stripePaymentIntentId: 'pi_1',
    ownerAmount: 11250,
    platformFeeAmount: 3750,
    currency: 'eur',
    booking: {
      transferRecord: null,
      car: { ownerId: 'owner1' },
    },
  };

  beforeEach(async () => {
    stripe = {
      paymentIntents: { retrieve: jest.fn() },
      transfers: { create: jest.fn() },
    };
    payoutsRepo = {
      findDuePayments: jest.fn(),
      claimNew: jest.fn(),
      claimRetry: jest.fn(),
      markFailed: jest.fn(),
    };
    ledgerRepo = { recordRelease: jest.fn() };
    depositsService = { autoRelease: jest.fn().mockResolvedValue(undefined) };
    prisma = {
      stripeAccount: {
        findUnique: jest.fn().mockResolvedValue({
          stripeAccountId: 'acct_1',
          transfersActive: true,
        }),
      },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(prisma)),
    };
    (prisma as any).transferRecord = { update: jest.fn() };
    (prisma as any).payment = { update: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayoutJobService,
        { provide: STRIPE_CLIENT, useValue: stripe },
        { provide: PayoutsRepository, useValue: payoutsRepo },
        { provide: LedgerRepository, useValue: ledgerRepo },
        { provide: DepositsService, useValue: depositsService },
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((_key: string, fallback: unknown) => fallback),
          },
        },
        { provide: SchedulerRegistry, useValue: { addInterval: jest.fn() } },
      ],
    }).compile();

    service = module.get(PayoutJobService);
  });

  it('creates exactly one Transfer for a due payment with no existing TransferRecord', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([basePayment]);
    payoutsRepo.claimNew.mockResolvedValue({ id: 'transfer1', attempts: 1 });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      latest_charge: 'ch_1',
    });
    stripe.transfers.create.mockResolvedValue({ id: 'tr_1' });

    await service.run();

    expect(stripe.transfers.create).toHaveBeenCalledTimes(1);
    expect(stripe.transfers.create).toHaveBeenCalledWith(
      {
        amount: 11250,
        currency: 'eur',
        destination: 'acct_1',
        source_transaction: 'ch_1',
        transfer_group: 'booking1',
      },
      { idempotencyKey: 'payouts:transfer:booking1' },
    );
    expect(ledgerRepo.recordRelease).toHaveBeenCalledWith(
      'booking1',
      11250,
      3750,
      'eur',
      prisma,
    );
    expect(depositsService.autoRelease).toHaveBeenCalledWith('booking1');
  });

  it('does not let a deposit auto-release failure affect the already-succeeded payout', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([basePayment]);
    payoutsRepo.claimNew.mockResolvedValue({ id: 'transfer1', attempts: 1 });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      latest_charge: 'ch_1',
    });
    stripe.transfers.create.mockResolvedValue({ id: 'tr_1' });
    depositsService.autoRelease.mockRejectedValue(new Error('stripe down'));

    await expect(service.run()).resolves.not.toThrow();

    expect(stripe.transfers.create).toHaveBeenCalledTimes(1);
    expect(payoutsRepo.markFailed).not.toHaveBeenCalled();
  });

  it('skips a payment whose TransferRecord was already claimed by another run', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([basePayment]);
    payoutsRepo.claimNew.mockResolvedValue(ALREADY_CLAIMED);

    await service.run();

    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it('does not touch a payment whose transfer already SUCCEEDED', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([
      {
        ...basePayment,
        booking: {
          ...basePayment.booking,
          transferRecord: {
            id: 'transfer1',
            status: TransferStatus.SUCCEEDED,
            attempts: 1,
            updatedAt: new Date(),
          },
        },
      },
    ]);

    await service.run();

    expect(payoutsRepo.claimRetry).not.toHaveBeenCalled();
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it('does not retry a FAILED transfer before its backoff window elapses', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([
      {
        ...basePayment,
        booking: {
          ...basePayment.booking,
          transferRecord: {
            id: 'transfer1',
            status: TransferStatus.FAILED,
            attempts: 1,
            updatedAt: new Date(), // just failed — 2^1 = 2 min backoff not elapsed
          },
        },
      },
    ]);

    await service.run();

    expect(payoutsRepo.claimRetry).not.toHaveBeenCalled();
  });

  it('retries a FAILED transfer once its backoff window has elapsed', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([
      {
        ...basePayment,
        booking: {
          ...basePayment.booking,
          transferRecord: {
            id: 'transfer1',
            status: TransferStatus.FAILED,
            attempts: 1,
            updatedAt: new Date(Date.now() - 10 * 60 * 1000), // 10 min ago
          },
        },
      },
    ]);
    payoutsRepo.claimRetry.mockResolvedValue(true);
    stripe.paymentIntents.retrieve.mockResolvedValue({
      latest_charge: 'ch_1',
    });
    stripe.transfers.create.mockResolvedValue({ id: 'tr_1' });

    await service.run();

    expect(payoutsRepo.claimRetry).toHaveBeenCalledWith('transfer1');
    expect(stripe.transfers.create).toHaveBeenCalledTimes(1);
  });

  it('marks the transfer FAILED (not DEAD_LETTER) below the retry limit', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([basePayment]);
    payoutsRepo.claimNew.mockResolvedValue({ id: 'transfer1', attempts: 1 });
    stripe.paymentIntents.retrieve.mockRejectedValue(new Error('network blip'));

    await service.run();

    expect(payoutsRepo.markFailed).toHaveBeenCalledWith(
      'transfer1',
      1,
      5,
      'network blip',
    );
  });

  it('never leaves the owner-payable/platform-revenue split off from amountOwner + amountPlatform', async () => {
    payoutsRepo.findDuePayments.mockResolvedValue([basePayment]);
    payoutsRepo.claimNew.mockResolvedValue({ id: 'transfer1', attempts: 1 });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      latest_charge: 'ch_1',
    });
    stripe.transfers.create.mockResolvedValue({ id: 'tr_1' });

    await service.run();

    const [, amountOwner, amountPlatform] = ledgerRepo.recordRelease.mock
      .calls[0] as [string, number, number, string];
    expect(amountOwner + amountPlatform).toBe(
      basePayment.ownerAmount + basePayment.platformFeeAmount,
    );
  });
});
