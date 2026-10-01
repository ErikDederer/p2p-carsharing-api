import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus, PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import Stripe from 'stripe';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { ERROR_CODES } from 'src/common/errors/error-codes';
import { PaymentsRepository } from './payments.repository';
import { calculatePlatformFee } from './fee-calculator';

// A payment is already "done" from the renter's point of view in any of
// these states — checkout must refuse to touch it again.
const ALREADY_PAID_STATUSES: PaymentStatus[] = [
  PaymentStatus.HELD,
  PaymentStatus.RELEASING,
  PaymentStatus.TRANSFERRED,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
];

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly repo: PaymentsRepository,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private getPlatformFeeBps(): number {
    return Number(this.config.get<string>('PLATFORM_FEE_BPS', '2500'));
  }

  async checkout(bookingId: string, renterId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.renterId !== renterId) {
      throw new ForbiddenException('This is not your booking');
    }
    if (booking.bookingStatus !== BookingStatus.CONFIRMED) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_NOT_CONFIRMED,
        message: 'Only confirmed bookings can be paid for',
      });
    }

    const existing = await this.repo.findByBookingId(bookingId);
    if (existing && ALREADY_PAID_STATUSES.includes(existing.status)) {
      return this.resumeCheckout(existing, bookingId);
    }

    // Unpaid past the deadline: the expiry job will release the dates, so
    // don't let a new payment attempt start now.
    if (booking.paymentDueAt && booking.paymentDueAt <= new Date()) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_PAYMENT_EXPIRED,
        message: 'The payment deadline for this booking has passed',
      });
    }

    if (existing) return this.resumeCheckout(existing, bookingId);

    // Amount and currency come from the booking snapshot — never from the
    // current listing price.
    const currency = booking.currency;
    const amountTotal = booking.totalPriceCents;
    const { platformFeeAmount, ownerAmount } = calculatePlatformFee(
      amountTotal,
      this.getPlatformFeeBps(),
    );

    const paymentIntent = await this.stripe.paymentIntents.create(
      {
        amount: amountTotal,
        currency,
        metadata: { bookingId },
      },
      { idempotencyKey: idempotencyKey('payments', 'checkout', bookingId) },
    );

    const payment = await this.repo.create({
      bookingId,
      stripePaymentIntentId: paymentIntent.id,
      amountTotal,
      platformFeeAmount,
      ownerAmount,
      currency,
    });

    return {
      paymentId: payment.id,
      clientSecret: paymentIntent.client_secret,
      amountTotal,
      currency,
    };
  }

  // A second call for the same booking (page refresh, failed card retried,
  // ...) must not create a duplicate charge attempt.
  private async resumeCheckout(
    existing: Awaited<ReturnType<PaymentsRepository['findByBookingId']>>,
    bookingId: string,
  ) {
    if (!existing) throw new NotFoundException('Payment not found');

    if (ALREADY_PAID_STATUSES.includes(existing.status)) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_ALREADY_PAID,
        message: 'This booking has already been paid',
      });
    }

    const paymentIntent = await this.stripe.paymentIntents.retrieve(
      existing.stripePaymentIntentId,
    );

    if (paymentIntent.status === 'succeeded') {
      throw new BadRequestException({
        code: ERROR_CODES.PAYMENT_STILL_PROCESSING,
        message:
          'This booking has already been paid — confirmation is still processing',
      });
    }

    if (paymentIntent.status !== 'canceled') {
      return {
        paymentId: existing.id,
        clientSecret: paymentIntent.client_secret,
        amountTotal: existing.amountTotal,
        currency: existing.currency,
      };
    }

    // The previous PaymentIntent is dead (canceled, e.g. after Stripe's
    // inactivity timeout) — create a fresh one. The idempotency key is
    // still deterministic: it's derived from the dead intent's own id, so
    // retrying this exact situation twice in a row can't create two new
    // PaymentIntents either.
    const fresh = await this.stripe.paymentIntents.create(
      {
        amount: existing.amountTotal,
        currency: existing.currency,
        metadata: { bookingId },
      },
      {
        idempotencyKey: idempotencyKey(
          'payments',
          `checkout-retry:${existing.stripePaymentIntentId}`,
          bookingId,
        ),
      },
    );

    await this.repo.updateStripePaymentIntent(existing.id, {
      stripePaymentIntentId: fresh.id,
      status: PaymentStatus.CREATED,
    });

    return {
      paymentId: existing.id,
      clientSecret: fresh.client_secret,
      amountTotal: existing.amountTotal,
      currency: existing.currency,
    };
  }
}
