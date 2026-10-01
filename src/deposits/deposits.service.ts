import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Deposit,
  DepositHoldStrategy,
  DepositStatus,
  Prisma,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { ERROR_CODES } from 'src/common/errors/error-codes';
import { DepositsRepository } from './deposits.repository';
import { decideDepositHoldStrategy } from './deposit-hold-strategy';

@Injectable()
export class DepositsService {
  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly repo: DepositsRepository,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private getPayoutHoldHours(): number {
    return Number(this.config.get<string>('PAYOUT_HOLD_HOURS', '48'));
  }

  // Requesting extended authorization requires the platform's Stripe
  // account to be on IC+ pricing (contact Stripe support to enable it) —
  // confirmed live that without it, confirming the PaymentIntent hard-fails
  // with invalid_request_error rather than silently falling back despite
  // the "if_available" qualifier. Defaults to false until that's confirmed
  // enabled on the live account.
  private isExtendedAuthEnabled(): boolean {
    return (
      this.config.get<string>('STRIPE_EXTENDED_AUTH_ENABLED', 'false') ===
      'true'
    );
  }

  private getMaxHoldDays(): number {
    if (this.isExtendedAuthEnabled()) {
      return Number(this.config.get<string>('DEPOSIT_MAX_HOLD_DAYS', '25'));
    }
    // Stripe's default (non-extended) authorization window for an online
    // card payment is ~7 days — keep a safety margin under it.
    return Number(
      this.config.get<string>('STRIPE_STANDARD_AUTH_MAX_DAYS', '5'),
    );
  }

  private buildPaymentIntentParams(
    amount: number,
    bookingId: string,
    holdStrategy: DepositHoldStrategy,
  ): Stripe.PaymentIntentCreateParams {
    return {
      amount,
      currency: 'eur',
      capture_method:
        holdStrategy === DepositHoldStrategy.AUTH_HOLD ? 'manual' : 'automatic',
      metadata: { bookingId, kind: 'deposit' },
      ...(holdStrategy === DepositHoldStrategy.AUTH_HOLD &&
      this.isExtendedAuthEnabled()
        ? {
            payment_method_options: {
              card: { request_extended_authorization: 'if_available' as const },
            },
          }
        : {}),
    };
  }

  // Optional per the car listing (Car.deposit): returns null when no
  // deposit applies. Mirrors PaymentsService.checkout's create/resume
  // shape so the frontend can drive both from one screen.
  async ensureDeposit(bookingId: string, renterId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.renterId !== renterId) {
      throw new ForbiddenException('This is not your booking');
    }

    // Snapshotted on the booking at request time — editing the listing's
    // deposit afterwards must not change what the renter agreed to.
    const depositAmount = booking.depositAmountCents;
    if (depositAmount <= 0) return null;

    const existing = await this.repo.findByBookingId(bookingId);
    if (existing) return this.resumeDeposit(existing, bookingId);

    const holdStrategy = decideDepositHoldStrategy(
      new Date(),
      booking.endAt,
      this.getPayoutHoldHours(),
      this.getMaxHoldDays(),
    );

    const paymentIntent = await this.stripe.paymentIntents.create(
      this.buildPaymentIntentParams(depositAmount, bookingId, holdStrategy),
      { idempotencyKey: idempotencyKey('deposits', 'checkout', bookingId) },
    );

    const deposit = await this.repo.create({
      bookingId,
      stripePaymentIntentId: paymentIntent.id,
      amount: depositAmount,
      holdStrategy,
    });

    return {
      depositId: deposit.id,
      clientSecret: paymentIntent.client_secret,
      amount: depositAmount,
      holdStrategy,
    };
  }

  private async resumeDeposit(existing: Deposit, bookingId: string) {
    if (
      existing.status !== DepositStatus.AUTHORIZED &&
      existing.status !== DepositStatus.CHARGED
    ) {
      throw new BadRequestException({
        code: ERROR_CODES.DEPOSIT_ALREADY_RESOLVED,
        message: `Deposit for this booking is already ${existing.status}`,
      });
    }

    const paymentIntent = await this.stripe.paymentIntents.retrieve(
      existing.stripePaymentIntentId,
    );

    if (paymentIntent.status !== 'canceled') {
      return {
        depositId: existing.id,
        clientSecret: paymentIntent.client_secret,
        amount: existing.amount,
        holdStrategy: existing.holdStrategy,
      };
    }

    const fresh = await this.stripe.paymentIntents.create(
      this.buildPaymentIntentParams(
        existing.amount,
        bookingId,
        existing.holdStrategy,
      ),
      {
        idempotencyKey: idempotencyKey(
          'deposits',
          `checkout-retry:${existing.stripePaymentIntentId}`,
          bookingId,
        ),
      },
    );

    await this.repo.updateStripePaymentIntent(existing.id, fresh.id);

    return {
      depositId: existing.id,
      clientSecret: fresh.client_secret,
      amount: existing.amount,
      holdStrategy: existing.holdStrategy,
    };
  }

  // Called once a booking's dispute window has passed with no open hold —
  // the same "no dispute" signal the main payout uses (admin holding the
  // Payment already keeps the booking out of the payout job entirely, so
  // this never runs while a dispute is open). No-op once an admin has made
  // a damage determination (capturedAmount set).
  async autoRelease(
    bookingId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const deposit = await this.repo.findByBookingId(bookingId);
    if (!deposit || deposit.capturedAmount !== null) return;

    if (deposit.status === DepositStatus.AUTHORIZED) {
      await this.stripe.paymentIntents.cancel(
        deposit.stripePaymentIntentId,
        {},
        { idempotencyKey: idempotencyKey('deposits', 'release', bookingId) },
      );
      await this.repo.updateStatus(
        deposit.id,
        DepositStatus.RELEASED,
        { releasedAt: new Date() },
        tx,
      );
    } else if (deposit.status === DepositStatus.CHARGED) {
      await this.stripe.refunds.create(
        { payment_intent: deposit.stripePaymentIntentId },
        { idempotencyKey: idempotencyKey('deposits', 'refund', bookingId) },
      );
      await this.repo.updateStatus(
        deposit.id,
        DepositStatus.REFUNDED,
        { releasedAt: new Date() },
        tx,
      );
    }
  }

  // Admin resolves a damage claim by capturing some/all of the deposit.
  async captureForDamage(bookingId: string, amount: number) {
    const deposit = await this.repo.findByBookingId(bookingId);
    if (!deposit) {
      throw new NotFoundException('No deposit found for this booking');
    }
    if (deposit.capturedAmount !== null) {
      throw new BadRequestException('This deposit has already been resolved');
    }
    if (!Number.isInteger(amount) || amount <= 0 || amount > deposit.amount) {
      throw new BadRequestException(
        `amount must be an integer between 1 and ${deposit.amount}`,
      );
    }

    if (deposit.status === DepositStatus.AUTHORIZED) {
      await this.stripe.paymentIntents.capture(
        deposit.stripePaymentIntentId,
        { amount_to_capture: amount },
        { idempotencyKey: idempotencyKey('deposits', 'capture', bookingId) },
      );
      return this.repo.updateStatus(deposit.id, DepositStatus.CAPTURED, {
        capturedAmount: amount,
      });
    }

    if (deposit.status === DepositStatus.CHARGED) {
      // Money is already on the platform balance — refund only the
      // difference, no capture call needed.
      if (amount < deposit.amount) {
        await this.stripe.refunds.create(
          {
            payment_intent: deposit.stripePaymentIntentId,
            amount: deposit.amount - amount,
          },
          {
            idempotencyKey: idempotencyKey(
              'deposits',
              'partial-refund',
              bookingId,
            ),
          },
        );
      }
      return this.repo.updateStatus(deposit.id, DepositStatus.CHARGED, {
        capturedAmount: amount,
      });
    }

    throw new BadRequestException(
      `Cannot capture a deposit in status ${deposit.status}`,
    );
  }
}
