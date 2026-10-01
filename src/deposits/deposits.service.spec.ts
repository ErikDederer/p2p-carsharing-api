import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingStatus,
  DepositActionType,
  DepositHoldStrategy,
  DepositStatus,
  PaymentStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsService } from './deposits.service';
import { DepositsRepository } from './deposits.repository';

const NOW = new Date('2026-09-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;

describe('DepositsService', () => {
  let service: DepositsService;
  let config: Record<string, string>;
  let stripe: {
    paymentIntents: {
      create: jest.Mock;
      retrieve: jest.Mock;
      cancel: jest.Mock;
      capture: jest.Mock;
    };
    refunds: { create: jest.Mock };
  };
  let repo: {
    findByBookingId: jest.Mock;
    create: jest.Mock;
    lock: jest.Mock;
    unlock: jest.Mock;
    scheduleRelease: jest.Mock;
    recordAction: jest.Mock;
  };
  let prisma: {
    booking: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock };
    deposit: { update: jest.Mock };
    $transaction: jest.Mock;
  };
  let ledger: {
    recordDepositHeld: jest.Mock;
    recordDepositReturned: jest.Mock;
  };

  // Starts in 24h (deposit window open, default 48h), ends 2 days later
  const booking = {
    id: 'b1',
    renterId: 'renter1',
    bookingStatus: BookingStatus.CONFIRMED,
    startAt: new Date(NOW.getTime() + 24 * HOUR),
    endAt: new Date(NOW.getTime() + 72 * HOUR),
    depositAmountCents: 20000,
    currency: 'eur',
    paymentDueAt: new Date(NOW.getTime() + 12 * HOUR),
    payment: null as null | { status: PaymentStatus },
  };

  const deposit = (patch: object = {}) => ({
    id: 'dep1',
    bookingId: 'b1',
    stripePaymentIntentId: 'pi_dep',
    amount: 20000,
    status: DepositStatus.AUTHORIZED,
    holdStrategy: DepositHoldStrategy.AUTH_HOLD,
    capturedAmount: null,
    authorizationExpiresAt: new Date(NOW.getTime() + 5 * 24 * HOUR),
    releaseDueAt: NOW,
    releaseAttempts: 0,
    lockedUntil: null,
    ...patch,
  });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    config = {};
    stripe = {
      paymentIntents: {
        create: jest
          .fn()
          .mockResolvedValue({ id: 'pi_new', client_secret: 'secret_new' }),
        retrieve: jest.fn(),
        cancel: jest.fn().mockResolvedValue({ status: 'canceled' }),
        capture: jest.fn().mockResolvedValue({}),
      },
      refunds: { create: jest.fn().mockResolvedValue({ id: 're_1' }) },
    };
    repo = {
      findByBookingId: jest.fn().mockResolvedValue(null),
      create: jest.fn((data: object) =>
        Promise.resolve({
          ...deposit(),
          ...data,
          status: DepositStatus.PENDING,
        }),
      ),
      lock: jest.fn().mockResolvedValue(deposit()),
      unlock: jest.fn().mockResolvedValue({}),
      scheduleRelease: jest.fn(),
      recordAction: jest.fn(),
    };
    prisma = {
      booking: {
        findUnique: jest.fn().mockResolvedValue(booking),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          bookingStatus: BookingStatus.COMPLETED,
          currency: 'eur',
        }),
      },
      deposit: { update: jest.fn((args: { data: object }) => args.data) },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    ledger = { recordDepositHeld: jest.fn(), recordDepositReturned: jest.fn() };
    service = new DepositsService(
      stripe as unknown as Stripe,
      repo as unknown as DepositsRepository,
      prisma as unknown as PrismaService,
      {
        get: jest.fn((k: string, fallback: unknown) => config[k] ?? fallback),
      } as unknown as ConfigService,
      ledger as unknown as LedgerRepository,
    );
  });

  afterEach(() => jest.useRealTimers());

  describe('ensureDeposit', () => {
    it('returns null when the booking has no deposit', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        depositAmountCents: 0,
      });
      await expect(service.ensureDeposit('b1', 'renter1')).resolves.toBeNull();
    });

    it('uses the amount snapshotted on the booking and starts PENDING', async () => {
      const result = await service.ensureDeposit('b1', 'renter1');

      expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 20000,
          currency: 'eur',
          capture_method: 'manual',
          metadata: { bookingId: 'b1', kind: 'deposit' },
        }),
        expect.anything(),
      );
      expect(result).toMatchObject({
        status: DepositStatus.PENDING,
        clientSecret: 'secret_new',
        amount: 20000,
        holdStrategy: DepositHoldStrategy.AUTH_HOLD,
      });
    });

    it('does not request extended authorization by default', async () => {
      await service.ensureDeposit('b1', 'renter1');
      const params = stripe.paymentIntents.create.mock.calls[0][0] as object;
      expect(params).not.toHaveProperty('payment_method_options');
    });

    it('requests extended authorization once STRIPE_EXTENDED_AUTH_ENABLED=true', async () => {
      config.STRIPE_EXTENDED_AUTH_ENABLED = 'true';
      await service.ensureDeposit('b1', 'renter1');
      expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          payment_method_options: {
            card: { request_extended_authorization: 'if_available' },
          },
        }),
        expect.anything(),
      );
    });

    it('charges and refunds later when the hold could not last until release', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        endAt: new Date(NOW.getTime() + 10 * 24 * HOUR),
      });

      await service.ensureDeposit('b1', 'renter1');

      expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({ capture_method: 'automatic' }),
        expect.anything(),
      );
    });

    it('is SCHEDULED (no PaymentIntent) until DEPOSIT_OPENS_HOURS_BEFORE_START', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        startAt: new Date(NOW.getTime() + 30 * 24 * HOUR),
        endAt: new Date(NOW.getTime() + 32 * 24 * HOUR),
      });

      const result = await service.ensureDeposit('b1', 'renter1');

      expect(result).toMatchObject({
        depositId: null,
        status: 'SCHEDULED',
        clientSecret: null,
        opensAt: new Date(NOW.getTime() + 28 * 24 * HOUR),
      });
      expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    it.each([
      BookingStatus.PENDING,
      BookingStatus.CANCELLED,
      BookingStatus.EXPIRED,
    ])(
      'refuses a %s booking (never a deposit for a booking that cannot be paid)',
      async (bookingStatus) => {
        prisma.booking.findUnique.mockResolvedValue({
          ...booking,
          bookingStatus,
        });

        await expect(service.ensureDeposit('b1', 'renter1')).rejects.toThrow(
          BadRequestException,
        );
        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
      },
    );

    it('refuses an unpaid booking past its payment deadline', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        paymentDueAt: new Date(NOW.getTime() - HOUR),
      });

      await expect(service.ensureDeposit('b1', 'renter1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('allows a paid booking even after the payment deadline', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        paymentDueAt: new Date(NOW.getTime() - HOUR),
        payment: { status: PaymentStatus.HELD },
      });

      await expect(
        service.ensureDeposit('b1', 'renter1'),
      ).resolves.toMatchObject({
        status: DepositStatus.PENDING,
      });
    });

    it('rejects when the booking belongs to someone else', async () => {
      await expect(service.ensureDeposit('b1', 'intruder')).rejects.toThrow();
    });

    it('returns no client secret once the deposit is secured', async () => {
      repo.findByBookingId.mockResolvedValue(deposit());

      await expect(
        service.ensureDeposit('b1', 'renter1'),
      ).resolves.toMatchObject({
        status: DepositStatus.AUTHORIZED,
        clientSecret: null,
      });
      expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    });

    it('resumes a pending deposit with the same client secret', async () => {
      repo.findByBookingId.mockResolvedValue(
        deposit({ status: DepositStatus.PENDING }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'requires_payment_method',
        client_secret: 'secret_existing',
      });

      await expect(
        service.ensureDeposit('b1', 'renter1'),
      ).resolves.toMatchObject({
        clientSecret: 'secret_existing',
      });
      expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    it('places a fresh hold when the previous one expired before pickup', async () => {
      repo.findByBookingId.mockResolvedValue(
        deposit({ status: DepositStatus.EXPIRED }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue({ status: 'canceled' });

      const result = await service.ensureDeposit('b1', 'renter1');

      expect(prisma.deposit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            stripePaymentIntentId: 'pi_new',
            status: DepositStatus.PENDING,
          }) as object,
        }),
      );
      expect(result?.clientSecret).toBe('secret_new');
    });

    it.each([
      DepositStatus.RELEASED,
      DepositStatus.CAPTURED,
      DepositStatus.CANCELED,
    ])('refuses to reopen a %s deposit', async (status) => {
      repo.findByBookingId.mockResolvedValue(deposit({ status }));

      await expect(service.ensureDeposit('b1', 'renter1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('processRelease', () => {
    it('cancels an authorization hold and marks it RELEASED', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'requires_capture',
      });

      await service.processRelease('dep1', NOW);

      expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith(
        'pi_dep',
        {},
        expect.objectContaining({
          idempotencyKey: expect.any(String) as string,
        }),
      );
      expect(prisma.deposit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: DepositStatus.RELEASED,
          }) as object,
        }),
      );
      expect(repo.recordAction).toHaveBeenCalledWith(
        expect.objectContaining({ type: DepositActionType.RELEASED }),
        prisma,
      );
    });

    it('refunds a charged deposit, books it in the ledger and marks REFUNDED', async () => {
      repo.lock.mockResolvedValue(
        deposit({
          status: DepositStatus.CHARGED,
          holdStrategy: DepositHoldStrategy.CHARGE_AND_REFUND,
        }),
      );
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'succeeded',
        currency: 'eur',
      });

      await service.processRelease('dep1', NOW);

      expect(stripe.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_dep' },
        expect.anything(),
      );
      expect(ledger.recordDepositReturned).toHaveBeenCalledWith(
        'dep1',
        20000,
        'eur',
        prisma,
      );
      expect(ledger.recordDepositHeld).not.toHaveBeenCalled();
    });

    it('cancels a deposit the renter never confirmed (booking cancelled)', async () => {
      repo.lock.mockResolvedValue(deposit({ status: DepositStatus.PENDING }));
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'requires_payment_method',
      });

      await service.processRelease('dep1', NOW);

      expect(prisma.deposit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: DepositStatus.CANCELED,
          }) as object,
        }),
      );
    });

    it('records the failure and retries later instead of throwing', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'requires_capture',
      });
      stripe.paymentIntents.cancel.mockRejectedValue(new Error('stripe down'));

      await expect(
        service.processRelease('dep1', NOW),
      ).resolves.toBeUndefined();

      expect(prisma.deposit.update).toHaveBeenCalledWith({
        where: { id: 'dep1' },
        data: {
          releaseAttempts: 1,
          lastError: 'stripe down',
          releaseDueAt: new Date(NOW.getTime() + 5 * 60 * 1000),
          lockedUntil: null,
        },
      });
      expect(repo.recordAction).toHaveBeenCalledWith(
        expect.objectContaining({ type: DepositActionType.RELEASE_FAILED }),
        prisma,
      );
    });

    it('waits while the payment is still processing', async () => {
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'processing',
      });

      await service.processRelease('dep1', NOW);

      expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(prisma.deposit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ releaseAttempts: 1 }) as object,
        }),
      );
    });

    it('does nothing when another worker holds the lock', async () => {
      repo.lock.mockResolvedValue(null);

      await service.processRelease('dep1', NOW);

      expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    });

    it.each([
      ['already captured for damage', { capturedAmount: 5000 }],
      ['not due yet', { releaseDueAt: new Date(NOW.getTime() + HOUR) }],
      ['already released', { status: DepositStatus.RELEASED }],
    ])('skips a deposit that is %s', async (_label, patch) => {
      repo.lock.mockResolvedValue(deposit(patch));

      await service.processRelease('dep1', NOW);

      expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(repo.unlock).toHaveBeenCalledWith('dep1');
    });
  });

  describe('releaseNow', () => {
    it('schedules for now and processes immediately', async () => {
      repo.findByBookingId.mockResolvedValue(deposit());
      stripe.paymentIntents.retrieve.mockResolvedValue({
        status: 'requires_capture',
      });

      await service.releaseNow('b1');

      expect(repo.scheduleRelease).toHaveBeenCalledWith('b1', NOW);
      expect(stripe.paymentIntents.cancel).toHaveBeenCalled();
    });
  });

  describe('captureForDamage', () => {
    beforeEach(() => repo.findByBookingId.mockResolvedValue(deposit()));

    it('captures part of a hold with reason and admin in the audit trail', async () => {
      await service.captureForDamage('b1', 5000, 'scratched bumper', 'admin1');

      expect(stripe.paymentIntents.capture).toHaveBeenCalledWith(
        'pi_dep',
        { amount_to_capture: 5000 },
        expect.anything(),
      );
      expect(ledger.recordDepositHeld).toHaveBeenCalledWith(
        'dep1',
        5000,
        'eur',
        prisma,
      );
      expect(repo.recordAction).toHaveBeenCalledWith(
        {
          depositId: 'dep1',
          type: DepositActionType.CAPTURED,
          amount: 5000,
          reason: 'scratched bumper',
          actorId: 'admin1',
          stripeObjectId: 'pi_dep',
        },
        prisma,
      );
      expect(prisma.deposit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: DepositStatus.CAPTURED,
            capturedAmount: 5000,
            releaseDueAt: null,
          }) as object,
        }),
      );
      expect(repo.unlock).toHaveBeenCalledWith('dep1');
    });

    it('refunds only the difference of a charged deposit', async () => {
      repo.lock.mockResolvedValue(
        deposit({
          status: DepositStatus.CHARGED,
          holdStrategy: DepositHoldStrategy.CHARGE_AND_REFUND,
        }),
      );

      await service.captureForDamage('b1', 5000, 'scratched bumper', 'admin1');

      expect(stripe.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_dep', amount: 15000 },
        expect.anything(),
      );
      expect(ledger.recordDepositReturned).toHaveBeenCalledWith(
        'dep1',
        15000,
        'eur',
        prisma,
      );
    });

    it('rejects more than the deposit', async () => {
      await expect(
        service.captureForDamage('b1', 20001, 'reason!', 'admin1'),
      ).rejects.toThrow(BadRequestException);
      expect(stripe.paymentIntents.capture).not.toHaveBeenCalled();
      expect(repo.unlock).toHaveBeenCalled();
    });

    it('rejects a second capture', async () => {
      repo.lock.mockResolvedValue(deposit({ capturedAmount: 100 }));
      await expect(
        service.captureForDamage('b1', 100, 'reason!', 'admin1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects capturing an expired authorization', async () => {
      repo.lock.mockResolvedValue(
        deposit({ authorizationExpiresAt: new Date(NOW.getTime() - 1) }),
      );
      await expect(
        service.captureForDamage('b1', 100, 'reason!', 'admin1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a claim before the car was handed over', async () => {
      prisma.booking.findUniqueOrThrow.mockResolvedValue({
        bookingStatus: BookingStatus.CONFIRMED,
        currency: 'eur',
      });
      await expect(
        service.captureForDamage('b1', 100, 'reason!', 'admin1'),
      ).rejects.toThrow(BadRequestException);
      expect(repo.lock).not.toHaveBeenCalled();
    });

    it('refuses while the release job is working on the deposit', async () => {
      repo.lock.mockResolvedValue(null);
      await expect(
        service.captureForDamage('b1', 100, 'reason!', 'admin1'),
      ).rejects.toThrow(ConflictException);
    });

    it('404s without a deposit', async () => {
      repo.findByBookingId.mockResolvedValue(null);
      await expect(
        service.captureForDamage('b1', 100, 'reason!', 'admin1'),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
