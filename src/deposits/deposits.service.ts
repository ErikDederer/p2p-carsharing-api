import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingStatus,
  Deposit,
  DepositActionType,
  DepositHoldStrategy,
  DepositStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { ERROR_CODES } from 'src/common/errors/error-codes';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import {
  DepositsRepository,
  RELEASABLE_DEPOSIT_STATUSES,
} from './deposits.repository';
import { decideDepositHoldStrategy } from './deposit-hold-strategy';

const HOUR_MS = 60 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_RELEASE_BACKOFF_MS = 6 * HOUR_MS;

// Resolved deposits — nothing left to confirm or release.
const RESOLVED_STATUSES: DepositStatus[] = [
  DepositStatus.CAPTURED,
  DepositStatus.RELEASED,
  DepositStatus.REFUNDED,
  DepositStatus.CANCELED,
];

// The renter has secured the deposit; no card action needed any more.
const SECURED_STATUSES: DepositStatus[] = [
  DepositStatus.AUTHORIZED,
  DepositStatus.CHARGED,
];

// PaymentIntent states in which the renter still has to (re)enter a card.
const AWAITING_CARD = new Set([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
]);

export type DepositView = {
  depositId: string | null;
  // SCHEDULED = not open yet (see opensAt), otherwise the Deposit status
  status: DepositStatus | 'SCHEDULED';
  // Only set while the renter has to confirm the card (stripe.confirmPayment)
  clientSecret: string | null;
  amount: number;
  currency: string;
  holdStrategy: DepositHoldStrategy | null;
  opensAt: Date | null;
  authorizationExpiresAt: Date | null;
};

@Injectable()
export class DepositsService {
  private readonly logger = new Logger(DepositsService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly repo: DepositsRepository,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly ledgerRepo: LedgerRepository,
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
    // Stripe's standard authorization window for a customer-initiated
    // online card payment is 7 days (docs.stripe.com/payments/
    // place-a-hold-on-a-payment-method) — keep a safety margin under it.
    return Number(
      this.config.get<string>('STRIPE_STANDARD_AUTH_MAX_DAYS', '5'),
    );
  }

  // How long before the rental start the deposit can be placed. Opening it
  // close to the start keeps an authorization hold valid for the whole
  // rental instead of charging far-future bookings months in advance.
  private getOpensHoursBeforeStart(): number {
    return Number(
      this.config.get<string>('DEPOSIT_OPENS_HOURS_BEFORE_START', '48'),
    );
  }

  private getMaxReleaseAttempts(): number {
    return Number(
      this.config.get<string>('DEPOSIT_RELEASE_MAX_ATTEMPTS', '10'),
    );
  }

  private buildPaymentIntentParams(
    amount: number,
    currency: string,
    bookingId: string,
    holdStrategy: DepositHoldStrategy,
  ): Stripe.PaymentIntentCreateParams {
    return {
      amount,
      currency,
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

  private view(
    deposit: Deposit,
    currency: string,
    clientSecret: string | null,
  ): DepositView {
    return {
      depositId: deposit.id,
      status: deposit.status,
      clientSecret,
      amount: deposit.amount,
      currency,
      holdStrategy: deposit.holdStrategy,
      opensAt: null,
      authorizationExpiresAt: deposit.authorizationExpiresAt,
    };
  }

  // Creates (or resumes) the deposit PaymentIntent for a booking. Returns
  // null when the booking has no deposit, and status SCHEDULED (no
  // clientSecret) while it's too early to place the hold.
  async ensureDeposit(
    bookingId: string,
    renterId: string,
  ): Promise<DepositView | null> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { payment: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.renterId !== renterId) {
      throw new ForbiddenException('This is not your booking');
    }

    // Snapshotted on the booking at request time — editing the listing's
    // deposit afterwards must not change what the renter agreed to.
    const amount = booking.depositAmountCents;
    if (amount <= 0) return null;

    // Never create a deposit for a booking that can't be paid.
    if (booking.bookingStatus !== BookingStatus.CONFIRMED) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_NOT_CONFIRMED,
        message: 'A deposit can only be placed for a confirmed booking',
      });
    }
    const now = new Date();
    const rentalPaid = booking.payment?.status === PaymentStatus.HELD;
    if (!rentalPaid && booking.paymentDueAt && booking.paymentDueAt <= now) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_PAYMENT_EXPIRED,
        message: 'The payment deadline for this booking has passed',
      });
    }

    const opensAt = new Date(
      booking.startAt.getTime() - this.getOpensHoursBeforeStart() * HOUR_MS,
    );
    const existing = await this.repo.findByBookingId(bookingId);
    if (!existing && now < opensAt) {
      return {
        depositId: null,
        status: 'SCHEDULED',
        clientSecret: null,
        amount,
        currency: booking.currency,
        holdStrategy: null,
        opensAt,
        authorizationExpiresAt: null,
      };
    }
    if (existing) return this.resumeDeposit(existing, booking);

    const holdStrategy = this.decideStrategy(now, booking.endAt);
    const paymentIntent = await this.stripe.paymentIntents.create(
      this.buildPaymentIntentParams(
        amount,
        booking.currency,
        bookingId,
        holdStrategy,
      ),
      {
        idempotencyKey: idempotencyKey(
          'deposits',
          `checkout:${holdStrategy}`,
          bookingId,
        ),
      },
    );

    let deposit: Deposit;
    try {
      deposit = await this.repo.create({
        bookingId,
        stripePaymentIntentId: paymentIntent.id,
        amount,
        holdStrategy,
      });
    } catch (err) {
      // A concurrent call (double click) created it first.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const winner = await this.repo.findByBookingId(bookingId);
        if (winner) return this.resumeDeposit(winner, booking);
      }
      throw err;
    }

    return this.view(deposit, booking.currency, paymentIntent.client_secret);
  }

  private decideStrategy(now: Date, endAt: Date) {
    return decideDepositHoldStrategy(
      now,
      endAt,
      this.getPayoutHoldHours(),
      this.getMaxHoldDays(),
    );
  }

  private async resumeDeposit(
    existing: Deposit,
    booking: { id: string; endAt: Date; currency: string },
  ): Promise<DepositView> {
    if (RESOLVED_STATUSES.includes(existing.status)) {
      throw new BadRequestException({
        code: ERROR_CODES.DEPOSIT_ALREADY_RESOLVED,
        message: `Deposit for this booking is already ${existing.status}`,
      });
    }
    if (SECURED_STATUSES.includes(existing.status)) {
      return this.view(existing, booking.currency, null);
    }

    // PENDING / FAILED / EXPIRED
    const paymentIntent = await this.stripe.paymentIntents.retrieve(
      existing.stripePaymentIntentId,
    );
    if (AWAITING_CARD.has(paymentIntent.status)) {
      return this.view(existing, booking.currency, paymentIntent.client_secret);
    }
    if (paymentIntent.status !== 'canceled') {
      // Authorized/charged/processing at Stripe but our webhook hasn't
      // landed yet — nothing for the renter to do.
      return this.view(existing, booking.currency, null);
    }

    // The previous PaymentIntent is dead (abandoned, or an authorization
    // that expired before pickup) — place a fresh one, re-deciding the
    // strategy for the time left from now.
    const holdStrategy = this.decideStrategy(new Date(), booking.endAt);
    const fresh = await this.stripe.paymentIntents.create(
      this.buildPaymentIntentParams(
        existing.amount,
        booking.currency,
        booking.id,
        holdStrategy,
      ),
      {
        idempotencyKey: idempotencyKey(
          'deposits',
          `checkout-retry:${existing.stripePaymentIntentId}`,
          booking.id,
        ),
      },
    );
    const updated = await this.prisma.deposit.update({
      where: { id: existing.id },
      data: {
        stripePaymentIntentId: fresh.id,
        status: DepositStatus.PENDING,
        holdStrategy,
        authorizationExpiresAt: null,
      },
    });
    return this.view(updated, booking.currency, fresh.client_secret);
  }

  // Schedules the deposit to be returned no earlier than `at`. Used on
  // completion (end of the payout hold window) and on cancellation (now).
  scheduleRelease(bookingId: string, at: Date, tx?: Prisma.TransactionClient) {
    return this.repo.scheduleRelease(bookingId, at, tx);
  }

  // Cancellation path: schedule for now and try right away; if Stripe is
  // unreachable the release job retries it.
  async releaseNow(bookingId: string): Promise<void> {
    await this.repo.scheduleRelease(bookingId, new Date());
    const deposit = await this.repo.findByBookingId(bookingId);
    if (deposit) await this.processRelease(deposit.id);
  }

  // Returns the deposit to the renter: cancels the hold / pending
  // PaymentIntent, or refunds a charged deposit. Never throws — failures
  // are recorded on the row and retried with backoff by the release job.
  async processRelease(depositId: string, now = new Date()): Promise<void> {
    const deposit = await this.repo.lock(depositId, now, LOCK_MS);
    if (!deposit) return;

    if (
      !RELEASABLE_DEPOSIT_STATUSES.includes(deposit.status) ||
      deposit.capturedAmount !== null ||
      !deposit.releaseDueAt ||
      deposit.releaseDueAt > now
    ) {
      await this.repo.unlock(deposit.id);
      return;
    }

    try {
      const intent = await this.stripe.paymentIntents.retrieve(
        deposit.stripePaymentIntentId,
      );
      if (intent.status === 'processing') {
        throw new Error('Deposit payment is still processing');
      }
      if (intent.status === 'succeeded') {
        await this.refundCharged(deposit, intent);
      } else {
        if (intent.status !== 'canceled') {
          await this.stripe.paymentIntents.cancel(
            deposit.stripePaymentIntentId,
            {},
            {
              idempotencyKey: idempotencyKey(
                'deposits',
                `release:${deposit.stripePaymentIntentId}`,
                deposit.bookingId,
              ),
            },
          );
        }
        const released =
          deposit.status === DepositStatus.AUTHORIZED
            ? DepositStatus.RELEASED
            : DepositStatus.CANCELED;
        await this.prisma.$transaction(async (tx) => {
          await tx.deposit.update({
            where: { id: deposit.id },
            data: {
              status: released,
              releasedAt: new Date(),
              releaseDueAt: null,
              lastError: null,
              lockedUntil: null,
            },
          });
          await this.repo.recordAction(
            {
              depositId: deposit.id,
              type:
                released === DepositStatus.RELEASED
                  ? DepositActionType.RELEASED
                  : DepositActionType.CANCELED,
              amount: deposit.amount,
              stripeObjectId: deposit.stripePaymentIntentId,
            },
            tx,
          );
        });
      }
    } catch (err) {
      await this.recordReleaseFailure(deposit, err, now);
    }
  }

  private async refundCharged(deposit: Deposit, intent: Stripe.PaymentIntent) {
    const refund = await this.stripe.refunds.create(
      { payment_intent: deposit.stripePaymentIntentId },
      {
        idempotencyKey: idempotencyKey(
          'deposits',
          `refund:${deposit.stripePaymentIntentId}`,
          deposit.bookingId,
        ),
      },
    );
    await this.prisma.$transaction(async (tx) => {
      // The charge may have succeeded before our webhook marked it CHARGED
      // — book it as held first so the ledger stays balanced.
      if (deposit.status !== DepositStatus.CHARGED) {
        await this.ledgerRepo.recordDepositHeld(
          deposit.id,
          deposit.amount,
          intent.currency,
          tx,
        );
      }
      await this.ledgerRepo.recordDepositReturned(
        deposit.id,
        deposit.amount,
        intent.currency,
        tx,
      );
      await tx.deposit.update({
        where: { id: deposit.id },
        data: {
          status: DepositStatus.REFUNDED,
          releasedAt: new Date(),
          releaseDueAt: null,
          lastError: null,
          lockedUntil: null,
        },
      });
      await this.repo.recordAction(
        {
          depositId: deposit.id,
          type: DepositActionType.REFUNDED,
          amount: deposit.amount,
          stripeObjectId: refund.id,
        },
        tx,
      );
    });
  }

  private async recordReleaseFailure(
    deposit: Deposit,
    err: unknown,
    now: Date,
  ) {
    const message = err instanceof Error ? err.message : String(err);
    const attempts = deposit.releaseAttempts + 1;
    const backoff = Math.min(
      2 ** (attempts - 1) * 5 * 60 * 1000,
      MAX_RELEASE_BACKOFF_MS,
    );
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.deposit.update({
          where: { id: deposit.id },
          data: {
            releaseAttempts: attempts,
            lastError: message.slice(0, 2000),
            releaseDueAt: new Date(now.getTime() + backoff),
            lockedUntil: null,
          },
        });
        await this.repo.recordAction(
          {
            depositId: deposit.id,
            type: DepositActionType.RELEASE_FAILED,
            reason: message.slice(0, 500),
          },
          tx,
        );
      });
    } catch (recordErr) {
      this.logger.error(
        `Could not record release failure of deposit ${deposit.id}: ${String(recordErr)}`,
      );
    }
    // Keeps retrying (capped backoff) — returning a renter's money is never
    // given up on; past the threshold it is escalated for a human.
    const level = attempts >= this.getMaxReleaseAttempts() ? 'error' : 'warn';
    this.logger[level](
      `${level === 'error' ? 'ALERT: ' : ''}deposit ${deposit.id} release attempt ${attempts} failed: ${message}`,
    );
  }

  // Admin resolves a damage claim by keeping some/all of the deposit.
  // Only after the car was handed over, with a stated reason, never more
  // than the deposit, and recorded in the deposit's audit trail.
  async captureForDamage(
    bookingId: string,
    amount: number,
    reason: string,
    actorId: string,
  ) {
    const found = await this.repo.findByBookingId(bookingId);
    if (!found) {
      throw new NotFoundException('No deposit found for this booking');
    }
    const booking = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: { bookingStatus: true, currency: true },
    });
    if (
      booking.bookingStatus !== BookingStatus.IN_PROGRESS &&
      booking.bookingStatus !== BookingStatus.COMPLETED
    ) {
      throw new BadRequestException(
        'Damage can only be claimed once the car has been handed over',
      );
    }

    const now = new Date();
    const deposit = await this.repo.lock(found.id, now, LOCK_MS);
    if (!deposit) {
      throw new ConflictException({
        code: ERROR_CODES.DEPOSIT_BUSY,
        message: 'The deposit is being processed right now, try again shortly',
      });
    }

    try {
      if (deposit.capturedAmount !== null) {
        throw new BadRequestException({
          code: ERROR_CODES.DEPOSIT_ALREADY_RESOLVED,
          message: 'This deposit has already been resolved',
        });
      }
      if (!Number.isInteger(amount) || amount <= 0 || amount > deposit.amount) {
        throw new BadRequestException(
          `amount must be an integer between 1 and ${deposit.amount}`,
        );
      }

      if (deposit.status === DepositStatus.AUTHORIZED) {
        if (
          deposit.authorizationExpiresAt &&
          deposit.authorizationExpiresAt <= now
        ) {
          throw new BadRequestException({
            code: ERROR_CODES.DEPOSIT_AUTHORIZATION_EXPIRED,
            message:
              'The card authorization has expired and cannot be captured',
          });
        }
        await this.stripe.paymentIntents.capture(
          deposit.stripePaymentIntentId,
          { amount_to_capture: amount },
          { idempotencyKey: idempotencyKey('deposits', 'capture', bookingId) },
        );
        return await this.finishCapture(
          deposit,
          amount,
          0,
          reason,
          actorId,
          booking.currency,
        );
      }

      if (deposit.status === DepositStatus.CHARGED) {
        // Money is already on the platform balance — refund only the
        // difference, no capture call needed.
        const returned = deposit.amount - amount;
        let refundId: string | null = null;
        if (returned > 0) {
          const refund = await this.stripe.refunds.create(
            { payment_intent: deposit.stripePaymentIntentId, amount: returned },
            {
              idempotencyKey: idempotencyKey(
                'deposits',
                'partial-refund',
                bookingId,
              ),
            },
          );
          refundId = refund.id;
        }
        return await this.finishCapture(
          deposit,
          amount,
          returned,
          reason,
          actorId,
          booking.currency,
          refundId,
        );
      }

      throw new BadRequestException(
        `Cannot capture a deposit in status ${deposit.status}`,
      );
    } finally {
      await this.repo
        .unlock(deposit.id)
        .catch((err) =>
          this.logger.error(
            `Could not unlock deposit ${deposit.id}: ${String(err)}`,
          ),
        );
    }
  }

  private finishCapture(
    deposit: Deposit,
    kept: number,
    returned: number,
    reason: string,
    actorId: string,
    currency: string,
    refundId: string | null = null,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (deposit.status === DepositStatus.AUTHORIZED) {
        await this.ledgerRepo.recordDepositHeld(deposit.id, kept, currency, tx);
      }
      if (returned > 0) {
        await this.ledgerRepo.recordDepositReturned(
          deposit.id,
          returned,
          currency,
          tx,
        );
      }
      await this.repo.recordAction(
        {
          depositId: deposit.id,
          type: DepositActionType.CAPTURED,
          amount: kept,
          reason,
          actorId,
          stripeObjectId: deposit.stripePaymentIntentId,
        },
        tx,
      );
      if (refundId) {
        await this.repo.recordAction(
          {
            depositId: deposit.id,
            type: DepositActionType.REFUNDED,
            amount: returned,
            actorId,
            stripeObjectId: refundId,
          },
          tx,
        );
      }
      return tx.deposit.update({
        where: { id: deposit.id },
        data: {
          status: DepositStatus.CAPTURED,
          capturedAmount: kept,
          releaseDueAt: null,
          releasedAt: returned > 0 ? new Date() : null,
          lastError: null,
        },
      });
    });
  }
}
