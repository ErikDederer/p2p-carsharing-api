import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  BookingActor,
  CancellationPolicy,
  PaymentStatus,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { CancellationService } from './cancellation.service';
import { RefundsRepository } from './refunds.repository';
import { DepositsService } from 'src/deposits/deposits.service';

describe('CancellationService', () => {
  let service: CancellationService;
  let stripe: {
    refunds: { create: jest.Mock };
    paymentIntents: { retrieve: jest.Mock };
    transfers: { create: jest.Mock };
  };
  let prisma: {
    payment: { findUnique: jest.Mock; update: jest.Mock };
    stripeAccount: { findUnique: jest.Mock };
    $transaction: jest.Mock;
    booking: {
      update: jest.Mock;
      updateMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
    };
    transferRecord: { create: jest.Mock };
  };
  let ledgerRepo: { recordRefund: jest.Mock; recordRelease: jest.Mock };
  let refundsRepo: { create: jest.Mock };
  let depositsService: { releaseNow: jest.Mock };

  const car = {
    ownerId: 'owner1',
    cancellationPolicy: CancellationPolicy.MODERATE,
  };
  // >=72h before start -> 100% refund under MODERATE
  const startAt = new Date('2026-09-10T12:00:00.000Z');
  const farFuture = new Date('2026-09-01T12:00:00.000Z');

  beforeEach(async () => {
    stripe = {
      refunds: { create: jest.fn() },
      paymentIntents: { retrieve: jest.fn() },
      transfers: { create: jest.fn() },
    };
    prisma = {
      payment: { findUnique: jest.fn(), update: jest.fn() },
      stripeAccount: { findUnique: jest.fn() },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(prisma)),
      booking: {
        update: jest.fn().mockResolvedValue({ id: 'booking1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'booking1', bookingStatus: 'CANCELLED' }),
      },
      transferRecord: { create: jest.fn() },
    };
    ledgerRepo = { recordRefund: jest.fn(), recordRelease: jest.fn() };
    refundsRepo = { create: jest.fn() };
    depositsService = { releaseNow: jest.fn().mockResolvedValue(undefined) };

    jest.useFakeTimers().setSystemTime(farFuture);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CancellationService,
        { provide: STRIPE_CLIENT, useValue: stripe },
        { provide: PrismaService, useValue: prisma },
        { provide: LedgerRepository, useValue: ledgerRepo },
        { provide: RefundsRepository, useValue: refundsRepo },
        { provide: DepositsService, useValue: depositsService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((_key: string, fallback: unknown) => fallback),
          },
        },
      ],
    }).compile();

    service = module.get(CancellationService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('just cancels the booking when there is no captured payment', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.RENTER,
    );

    expect(prisma.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'booking1',
        bookingStatus: { in: ['PENDING', 'CONFIRMED'] },
      },
      data: {
        bookingStatus: 'CANCELLED',
        cancelledAt: expect.any(Date) as Date,
        cancelledBy: BookingActor.RENTER,
      },
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it('fully refunds and marks the payment REFUNDED well before the start', async () => {
    prisma.payment.findUnique.mockResolvedValue({
      id: 'payment1',
      bookingId: 'booking1',
      stripePaymentIntentId: 'pi_1',
      amountTotal: 20000,
      currency: 'eur',
      status: PaymentStatus.HELD,
    });
    stripe.refunds.create.mockResolvedValue({
      id: 're_1',
      status: 'succeeded',
    });
    refundsRepo.create.mockResolvedValue({ id: 'refund1' });

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.RENTER,
    );

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: 'pi_1', amount: 20000 },
      { idempotencyKey: 'refunds:cancel:booking1' },
    );
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'payment1' },
      data: { status: PaymentStatus.REFUNDED },
    });
    expect(ledgerRepo.recordRefund).toHaveBeenCalledWith(
      'refund1',
      20000,
      'eur',
      prisma,
    );
    expect(stripe.transfers.create).not.toHaveBeenCalled();
  });

  it('splits a forfeited amount 50/50 and pays the owner immediately when cancelling late', async () => {
    jest.setSystemTime(new Date('2026-09-10T11:30:00.000Z')); // 30 min before start -> MODERATE 0% refund
    prisma.payment.findUnique.mockResolvedValue({
      id: 'payment1',
      bookingId: 'booking1',
      stripePaymentIntentId: 'pi_1',
      amountTotal: 20001, // odd cents to exercise the floor/remainder split
      currency: 'eur',
      status: PaymentStatus.HELD,
    });
    prisma.stripeAccount.findUnique.mockResolvedValue({
      stripeAccountId: 'acct_1',
      transfersActive: true,
    });
    stripe.paymentIntents.retrieve.mockResolvedValue({ latest_charge: 'ch_1' });
    stripe.transfers.create.mockResolvedValue({ id: 'tr_1' });

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.RENTER,
    );

    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(stripe.transfers.create).toHaveBeenCalledWith(
      {
        amount: 10000, // floor(20001 * 0.5)
        currency: 'eur',
        destination: 'acct_1',
        source_transaction: 'ch_1',
        transfer_group: 'booking1',
      },
      { idempotencyKey: 'cancellation-fee:transfer:booking1' },
    );
    expect(prisma.transferRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: 'booking1',
        amountOwner: 10000,
        amountPlatform: 10001,
      }),
    });
    expect(ledgerRepo.recordRelease).toHaveBeenCalledWith(
      'booking1',
      10000,
      10001,
      'eur',
      prisma,
    );
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'payment1' },
      data: { status: PaymentStatus.TRANSFERRED },
    });
  });

  it('keeps the whole forfeited amount as platform revenue when the owner has no payout capability', async () => {
    jest.setSystemTime(new Date('2026-09-10T11:30:00.000Z'));
    prisma.payment.findUnique.mockResolvedValue({
      id: 'payment1',
      bookingId: 'booking1',
      stripePaymentIntentId: 'pi_1',
      amountTotal: 20000,
      currency: 'eur',
      status: PaymentStatus.HELD,
    });
    prisma.stripeAccount.findUnique.mockResolvedValue({
      stripeAccountId: 'acct_1',
      transfersActive: false,
    });

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.RENTER,
    );

    expect(stripe.transfers.create).not.toHaveBeenCalled();
    expect(prisma.transferRecord.create).not.toHaveBeenCalled();
    expect(ledgerRepo.recordRelease).toHaveBeenCalledWith(
      'booking1',
      0,
      20000,
      'eur',
      prisma,
    );
  });

  it('marks the payment PARTIALLY_REFUNDED when only part of the total is refunded', async () => {
    jest.setSystemTime(new Date('2026-09-09T02:00:00.000Z')); // 34h before start -> MODERATE 50%
    prisma.payment.findUnique.mockResolvedValue({
      id: 'payment1',
      bookingId: 'booking1',
      stripePaymentIntentId: 'pi_1',
      amountTotal: 20000,
      currency: 'eur',
      status: PaymentStatus.HELD,
    });
    stripe.refunds.create.mockResolvedValue({
      id: 're_1',
      status: 'succeeded',
    });
    refundsRepo.create.mockResolvedValue({ id: 'refund1' });
    prisma.stripeAccount.findUnique.mockResolvedValue({
      stripeAccountId: 'acct_1',
      transfersActive: true,
    });
    stripe.paymentIntents.retrieve.mockResolvedValue({ latest_charge: 'ch_1' });
    stripe.transfers.create.mockResolvedValue({ id: 'tr_1' });

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.RENTER,
    );

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: 'pi_1', amount: 10000 },
      { idempotencyKey: 'refunds:cancel:booking1' },
    );
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'payment1' },
      data: { status: PaymentStatus.PARTIALLY_REFUNDED },
    });
  });

  it('releases the deposit after cancelling, whoever cancels', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.OWNER,
    );

    expect(depositsService.releaseNow).toHaveBeenCalledWith('booking1');
  });

  it('does not fail the cancellation when the deposit release fails (job retries)', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);
    depositsService.releaseNow.mockRejectedValue(new Error('stripe down'));

    await expect(
      service.cancelWithRefund('booking1', car, startAt, BookingActor.RENTER),
    ).resolves.toMatchObject({ id: 'booking1' });
  });

  it('does not touch the deposit when the booking was not cancelled (lost a race)', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);
    prisma.booking.updateMany.mockResolvedValue({ count: 0 });
    prisma.booking.findUniqueOrThrow.mockResolvedValue({
      id: 'booking1',
      bookingStatus: 'IN_PROGRESS',
    });

    await service.cancelWithRefund(
      'booking1',
      car,
      startAt,
      BookingActor.RENTER,
    );

    expect(depositsService.releaseNow).not.toHaveBeenCalled();
  });
});
