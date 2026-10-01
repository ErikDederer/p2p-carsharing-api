import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DepositHoldStrategy, DepositStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { DepositsService } from './deposits.service';
import { DepositsRepository } from './deposits.repository';

describe('DepositsService', () => {
  let service: DepositsService;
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
    updateStripePaymentIntent: jest.Mock;
    updateStatus: jest.Mock;
  };
  let prisma: { booking: { findUnique: jest.Mock } };

  const booking = {
    id: 'booking1',
    renterId: 'renter1',
    endAt: new Date('2026-09-02T00:00:00.000Z'), // short rental -> AUTH_HOLD even under the standard (non-extended) cap
    depositAmountCents: 20000,
  };

  beforeEach(async () => {
    stripe = {
      paymentIntents: {
        create: jest.fn(),
        retrieve: jest.fn(),
        cancel: jest.fn(),
        capture: jest.fn(),
      },
      refunds: { create: jest.fn() },
    };
    repo = {
      findByBookingId: jest.fn(),
      create: jest.fn(),
      updateStripePaymentIntent: jest.fn(),
      updateStatus: jest.fn(),
    };
    prisma = { booking: { findUnique: jest.fn().mockResolvedValue(booking) } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DepositsService,
        { provide: STRIPE_CLIENT, useValue: stripe },
        { provide: DepositsRepository, useValue: repo },
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((_key: string, fallback: unknown) => fallback),
          },
        },
      ],
    }).compile();

    service = module.get(DepositsService);
    jest.useFakeTimers().setSystemTime(new Date('2026-09-01T00:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('ensureDeposit', () => {
    it('returns null when the car has no deposit', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        depositAmountCents: 0,
      });

      const result = await service.ensureDeposit('booking1', 'renter1');

      expect(result).toBeNull();
      expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    it('creates a manual-capture PaymentIntent for a short rental, without extended auth by default', async () => {
      repo.findByBookingId.mockResolvedValue(null);
      stripe.paymentIntents.create.mockResolvedValue({
        id: 'pi_dep_1',
        client_secret: 'secret_dep_1',
      });
      repo.create.mockResolvedValue({ id: 'deposit1' });

      const result = await service.ensureDeposit('booking1', 'renter1');

      // No payment_method_options / request_extended_authorization here —
      // STRIPE_EXTENDED_AUTH_ENABLED defaults to false because a standard
      // (non-IC+) Stripe account gets a hard error requesting it (confirmed
      // live: "not eligible for the requested card features").
      expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
        {
          amount: 20000,
          currency: 'eur',
          capture_method: 'manual',
          metadata: { bookingId: 'booking1', kind: 'deposit' },
        },
        { idempotencyKey: 'deposits:checkout:booking1' },
      );
      expect(repo.create).toHaveBeenCalledWith({
        bookingId: 'booking1',
        stripePaymentIntentId: 'pi_dep_1',
        amount: 20000,
        holdStrategy: DepositHoldStrategy.AUTH_HOLD,
      });
      expect(result).toEqual({
        depositId: 'deposit1',
        clientSecret: 'secret_dep_1',
        amount: 20000,
        holdStrategy: DepositHoldStrategy.AUTH_HOLD,
      });
    });

    it('falls back to CHARGE_AND_REFUND past the tighter standard-auth cap even for a rental well under 25 days', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        endAt: new Date('2026-09-10T00:00:00.000Z'), // 9 days out — fine for extended auth (25d) but not the 5-day standard cap
      });
      repo.findByBookingId.mockResolvedValue(null);
      stripe.paymentIntents.create.mockResolvedValue({
        id: 'pi_dep_1',
        client_secret: 'secret_dep_1',
      });
      repo.create.mockResolvedValue({ id: 'deposit1' });

      await service.ensureDeposit('booking1', 'renter1');

      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          holdStrategy: DepositHoldStrategy.CHARGE_AND_REFUND,
        }),
      );
    });

    it('requests extended authorization once STRIPE_EXTENDED_AUTH_ENABLED is turned on', async () => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          DepositsService,
          { provide: STRIPE_CLIENT, useValue: stripe },
          { provide: DepositsRepository, useValue: repo },
          { provide: PrismaService, useValue: prisma },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string, fallback: unknown) =>
                key === 'STRIPE_EXTENDED_AUTH_ENABLED' ? 'true' : fallback,
              ),
            },
          },
        ],
      }).compile();
      const extendedAuthService = module.get(DepositsService);

      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        endAt: new Date('2026-09-10T00:00:00.000Z'), // beyond the 5-day standard cap, within the 25-day extended one
      });
      repo.findByBookingId.mockResolvedValue(null);
      stripe.paymentIntents.create.mockResolvedValue({
        id: 'pi_dep_1',
        client_secret: 'secret_dep_1',
      });
      repo.create.mockResolvedValue({ id: 'deposit1' });

      await extendedAuthService.ensureDeposit('booking1', 'renter1');

      expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          payment_method_options: {
            card: { request_extended_authorization: 'if_available' },
          },
        }),
        expect.anything(),
      );
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          holdStrategy: DepositHoldStrategy.AUTH_HOLD,
        }),
      );
    });

    it('creates an automatic-capture PaymentIntent for a long rental (CHARGE_AND_REFUND)', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        endAt: new Date('2026-12-01T00:00:00.000Z'), // far beyond the max hold window
      });
      repo.findByBookingId.mockResolvedValue(null);
      stripe.paymentIntents.create.mockResolvedValue({
        id: 'pi_dep_1',
        client_secret: 'secret_dep_1',
      });
      repo.create.mockResolvedValue({ id: 'deposit1' });

      await service.ensureDeposit('booking1', 'renter1');

      expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({ capture_method: 'automatic' }),
        expect.anything(),
      );
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          holdStrategy: DepositHoldStrategy.CHARGE_AND_REFUND,
        }),
      );
    });

    it('rejects when the booking belongs to someone else', async () => {
      await expect(
        service.ensureDeposit('booking1', 'someone-else'),
      ).rejects.toThrow('This is not your booking');
    });
  });

  describe('autoRelease', () => {
    it('cancels the hold and marks RELEASED for an AUTH_HOLD deposit', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.AUTHORIZED,
        stripePaymentIntentId: 'pi_dep_1',
        capturedAmount: null,
      });

      await service.autoRelease('booking1');

      expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith(
        'pi_dep_1',
        {},
        { idempotencyKey: 'deposits:release:booking1' },
      );
      expect(repo.updateStatus).toHaveBeenCalledWith(
        'deposit1',
        DepositStatus.RELEASED,
        { releasedAt: expect.any(Date) },
        undefined,
      );
    });

    it('refunds and marks REFUNDED for a CHARGE_AND_REFUND deposit', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.CHARGED,
        stripePaymentIntentId: 'pi_dep_1',
        capturedAmount: null,
      });

      await service.autoRelease('booking1');

      expect(stripe.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_dep_1' },
        { idempotencyKey: 'deposits:refund:booking1' },
      );
      expect(repo.updateStatus).toHaveBeenCalledWith(
        'deposit1',
        DepositStatus.REFUNDED,
        { releasedAt: expect.any(Date) },
        undefined,
      );
    });

    it('does nothing when there is no deposit for the booking', async () => {
      repo.findByBookingId.mockResolvedValue(null);

      await service.autoRelease('booking1');

      expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('skips a deposit an admin has already resolved (capturedAmount set)', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.AUTHORIZED,
        stripePaymentIntentId: 'pi_dep_1',
        capturedAmount: 5000,
      });

      await service.autoRelease('booking1');

      expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
      expect(repo.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('captureForDamage', () => {
    it('captures part of an AUTH_HOLD deposit', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.AUTHORIZED,
        stripePaymentIntentId: 'pi_dep_1',
        amount: 20000,
        capturedAmount: null,
      });

      await service.captureForDamage('booking1', 5000);

      expect(stripe.paymentIntents.capture).toHaveBeenCalledWith(
        'pi_dep_1',
        { amount_to_capture: 5000 },
        { idempotencyKey: 'deposits:capture:booking1' },
      );
      expect(repo.updateStatus).toHaveBeenCalledWith(
        'deposit1',
        DepositStatus.CAPTURED,
        { capturedAmount: 5000 },
      );
    });

    it('refunds only the difference for a CHARGE_AND_REFUND deposit', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.CHARGED,
        stripePaymentIntentId: 'pi_dep_1',
        amount: 20000,
        capturedAmount: null,
      });

      await service.captureForDamage('booking1', 5000);

      expect(stripe.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_dep_1', amount: 15000 },
        { idempotencyKey: 'deposits:partial-refund:booking1' },
      );
      expect(stripe.paymentIntents.capture).not.toHaveBeenCalled();
    });

    it('rejects capturing more than the deposit amount', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.AUTHORIZED,
        amount: 20000,
        capturedAmount: null,
      });

      await expect(service.captureForDamage('booking1', 25000)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects capturing an already-resolved deposit', async () => {
      repo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.AUTHORIZED,
        amount: 20000,
        capturedAmount: 1000,
      });

      await expect(service.captureForDamage('booking1', 500)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFoundException when there is no deposit', async () => {
      repo.findByBookingId.mockResolvedValue(null);

      await expect(service.captureForDamage('booking1', 500)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
