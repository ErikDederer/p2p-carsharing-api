import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { BookingStatus, PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { PaymentsService } from './payments.service';
import { PaymentsRepository } from './payments.repository';

describe('PaymentsService', () => {
  let service: PaymentsService;
  let stripe: {
    paymentIntents: { create: jest.Mock; retrieve: jest.Mock };
  };
  let repo: {
    findByBookingId: jest.Mock;
    create: jest.Mock;
    updateStripePaymentIntent: jest.Mock;
  };
  let prisma: { booking: { findUnique: jest.Mock } };

  const booking = {
    id: 'booking1',
    renterId: 'renter1',
    totalPrice: 150, // legacy Decimal column, no longer read by checkout
    totalPriceCents: 15000,
    currency: 'eur',
    paymentDueAt: null,
    bookingStatus: BookingStatus.CONFIRMED,
  };

  beforeEach(async () => {
    stripe = {
      paymentIntents: { create: jest.fn(), retrieve: jest.fn() },
    };
    repo = {
      findByBookingId: jest.fn(),
      create: jest.fn(),
      updateStripePaymentIntent: jest.fn(),
    };
    prisma = { booking: { findUnique: jest.fn().mockResolvedValue(booking) } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: STRIPE_CLIENT, useValue: stripe },
        { provide: PaymentsRepository, useValue: repo },
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: { get: jest.fn(() => '2500') },
        },
      ],
    }).compile();

    service = module.get(PaymentsService);
  });

  it('creates a PaymentIntent with the correct amount and 25/75 split', async () => {
    repo.findByBookingId.mockResolvedValue(null);
    stripe.paymentIntents.create.mockResolvedValue({
      id: 'pi_1',
      client_secret: 'secret_1',
    });
    repo.create.mockResolvedValue({ id: 'payment1' });

    const result = await service.checkout('booking1', 'renter1');

    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
      { amount: 15000, currency: 'eur', metadata: { bookingId: 'booking1' } },
      { idempotencyKey: 'payments:checkout:booking1' },
    );
    expect(repo.create).toHaveBeenCalledWith({
      bookingId: 'booking1',
      stripePaymentIntentId: 'pi_1',
      amountTotal: 15000,
      platformFeeAmount: 3750,
      ownerAmount: 11250,
      currency: 'eur',
    });
    expect(result).toEqual({
      paymentId: 'payment1',
      clientSecret: 'secret_1',
      amountTotal: 15000,
      currency: 'eur',
    });
  });

  it("rejects checkout for someone else's booking", async () => {
    await expect(service.checkout('booking1', 'someone-else')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('rejects checkout for a booking that is not CONFIRMED', async () => {
    prisma.booking.findUnique.mockResolvedValue({
      ...booking,
      bookingStatus: BookingStatus.PENDING,
    });

    await expect(service.checkout('booking1', 'renter1')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('throws NotFoundException when the booking does not exist', async () => {
    prisma.booking.findUnique.mockResolvedValue(null);

    await expect(service.checkout('missing', 'renter1')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('rejects a second checkout once the payment is already HELD', async () => {
    repo.findByBookingId.mockResolvedValue({
      id: 'payment1',
      status: PaymentStatus.HELD,
      stripePaymentIntentId: 'pi_1',
    });

    await expect(service.checkout('booking1', 'renter1')).rejects.toThrow(
      BadRequestException,
    );
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('resumes an existing non-terminal PaymentIntent without creating a new one', async () => {
    repo.findByBookingId.mockResolvedValue({
      id: 'payment1',
      status: PaymentStatus.CREATED,
      stripePaymentIntentId: 'pi_1',
      amountTotal: 15000,
      currency: 'eur',
    });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_1',
      status: 'requires_payment_method',
      client_secret: 'secret_1',
    });

    const result = await service.checkout('booking1', 'renter1');

    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(result).toEqual({
      paymentId: 'payment1',
      clientSecret: 'secret_1',
      amountTotal: 15000,
      currency: 'eur',
    });
  });

  it('creates a fresh PaymentIntent when the stored one was canceled', async () => {
    repo.findByBookingId.mockResolvedValue({
      id: 'payment1',
      status: PaymentStatus.CREATED,
      stripePaymentIntentId: 'pi_old',
      amountTotal: 15000,
      currency: 'eur',
    });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_old',
      status: 'canceled',
    });
    stripe.paymentIntents.create.mockResolvedValue({
      id: 'pi_new',
      client_secret: 'secret_new',
    });

    const result = await service.checkout('booking1', 'renter1');

    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
      { amount: 15000, currency: 'eur', metadata: { bookingId: 'booking1' } },
      { idempotencyKey: 'payments:checkout-retry:pi_old:booking1' },
    );
    expect(repo.updateStripePaymentIntent).toHaveBeenCalledWith('payment1', {
      stripePaymentIntentId: 'pi_new',
      status: PaymentStatus.CREATED,
    });
    expect(result.clientSecret).toBe('secret_new');
  });

  it('rejects resuming a payment that Stripe already reports as succeeded', async () => {
    repo.findByBookingId.mockResolvedValue({
      id: 'payment1',
      status: PaymentStatus.PROCESSING,
      stripePaymentIntentId: 'pi_1',
      amountTotal: 15000,
      currency: 'eur',
    });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_1',
      status: 'succeeded',
    });

    await expect(service.checkout('booking1', 'renter1')).rejects.toThrow(
      BadRequestException,
    );
  });
});
