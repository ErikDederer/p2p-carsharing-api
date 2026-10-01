import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  BookingStatus,
  DepositHoldStrategy,
  DepositStatus,
  PaymentStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { resolvePaymentTransition } from './payment-state-machine';
import { PermanentWebhookError } from './webhook-errors';

// Refund states in which the money did not (and will not) leave the
// platform.
const REFUND_NOT_SENT = new Set(['failed', 'canceled']);

// Bookings for which a captured rental payment is expected.
const PAYABLE_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.CONFIRMED,
  BookingStatus.IN_PROGRESS,
  BookingStatus.COMPLETED,
];

// Brings local rows in line with the *current* state of the Stripe object.
// Handlers never trust the event payload's snapshot: Stripe doesn't
// guarantee delivery order, so they re-read the object and apply only
// forward transitions. That makes them safe to run any number of times, in
// any order, from webhooks and from the reconciliation job alike.
@Injectable()
export class StripeSyncService {
  private readonly logger = new Logger(StripeSyncService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly prisma: PrismaService,
    private readonly ledgerRepo: LedgerRepository,
  ) {}

  async syncPaymentIntent(paymentIntentId: string): Promise<void> {
    const intent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
    if (intent.metadata?.kind === 'deposit') {
      await this.syncDepositIntent(intent);
    } else {
      await this.syncRentalIntent(intent);
    }
  }

  private async syncRentalIntent(intent: Stripe.PaymentIntent) {
    const payment = await this.prisma.payment.findUnique({
      where: { stripePaymentIntentId: intent.id },
    });

    if (!payment) {
      const bookingId = intent.metadata?.bookingId;
      if (!bookingId) {
        this.logger.debug(`PaymentIntent ${intent.id} is not ours, ignoring`);
        return;
      }
      const current = await this.prisma.payment.findUnique({
        where: { bookingId },
      });
      if (!current) {
        // The webhook beat PaymentsService writing the Payment row (it is
        // created right after the PaymentIntent). Retry later.
        throw new Error(
          `No Payment row yet for PaymentIntent ${intent.id} (booking ${bookingId})`,
        );
      }
      // An event for a PaymentIntent that was replaced by a newer one.
      // Replacement only happens once the old one is canceled, so money
      // moving on it means something is badly wrong — escalate.
      if (
        ['succeeded', 'requires_capture', 'processing'].includes(intent.status)
      ) {
        throw new PermanentWebhookError(
          `Replaced PaymentIntent ${intent.id} is ${intent.status} for booking ${bookingId} (current ${current.stripePaymentIntentId})`,
        );
      }
      this.logger.debug(`Ignoring stale PaymentIntent ${intent.id}`);
      return;
    }

    if (intent.metadata?.bookingId !== payment.bookingId) {
      throw new PermanentWebhookError(
        `PaymentIntent ${intent.id} belongs to booking ${intent.metadata?.bookingId}, Payment ${payment.id} to ${payment.bookingId}`,
      );
    }
    if (
      intent.amount !== payment.amountTotal ||
      intent.currency !== payment.currency
    ) {
      throw new PermanentWebhookError(
        `PaymentIntent ${intent.id} is ${intent.amount} ${intent.currency}, expected ${payment.amountTotal} ${payment.currency}`,
      );
    }

    const target = this.rentalTargetStatus(intent);
    if (!target) return;

    const decision = resolvePaymentTransition(payment.status, target);
    if (!decision.apply) {
      this.logger.debug(`Payment ${payment.id}: ${decision.reason}`);
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // Compare-and-set on the status we decided from: two concurrent
      // events for the same intent can't both write the capture entry.
      const updated = await tx.payment.updateMany({
        where: { id: payment.id, status: payment.status },
        data: {
          status: decision.nextStatus,
          ...(decision.nextStatus === PaymentStatus.HELD
            ? { capturedAt: new Date() }
            : {}),
        },
      });
      if (updated.count !== 1) {
        throw new Error(`Payment ${payment.id} changed concurrently, retrying`);
      }
      if (decision.nextStatus === PaymentStatus.HELD) {
        await this.ledgerRepo.recordCapture(
          payment.id,
          payment.amountTotal,
          payment.currency,
          tx,
        );
      }
    });

    if (decision.nextStatus === PaymentStatus.HELD) {
      const booking = await this.prisma.booking.findUnique({
        where: { id: payment.bookingId },
        select: { bookingStatus: true },
      });
      if (
        booking &&
        !PAYABLE_BOOKING_STATUSES.includes(booking.bookingStatus)
      ) {
        // Paid after the booking was cancelled/expired. The money is
        // recorded (escrow) and never paid out (no completion = no payout
        // window); refunding it is handled by the cancellation flow.
        this.logger.error(
          `ALERT: payment ${payment.id} captured for ${booking.bookingStatus} booking ${payment.bookingId} — needs refund`,
        );
      }
    }
  }

  private rentalTargetStatus(
    intent: Stripe.PaymentIntent,
  ): PaymentStatus | null {
    switch (intent.status) {
      case 'succeeded':
        return PaymentStatus.HELD;
      case 'processing':
        return PaymentStatus.PROCESSING;
      case 'canceled':
        return PaymentStatus.CANCELED;
      case 'requires_payment_method':
        // Back to requires_payment_method after an attempt = that attempt
        // failed; without last_payment_error it simply hasn't been tried.
        return intent.last_payment_error ? PaymentStatus.FAILED : null;
      default:
        return null;
    }
  }

  private async syncDepositIntent(intent: Stripe.PaymentIntent) {
    const deposit = await this.prisma.deposit.findUnique({
      where: { stripePaymentIntentId: intent.id },
    });
    if (!deposit) {
      const bookingId = intent.metadata?.bookingId;
      const current = bookingId
        ? await this.prisma.deposit.findUnique({ where: { bookingId } })
        : null;
      if (bookingId && !current) {
        throw new Error(
          `No Deposit row yet for PaymentIntent ${intent.id} (booking ${bookingId})`,
        );
      }
      if (
        current &&
        ['succeeded', 'requires_capture'].includes(intent.status)
      ) {
        throw new PermanentWebhookError(
          `Replaced deposit PaymentIntent ${intent.id} is ${intent.status} for booking ${bookingId}`,
        );
      }
      return;
    }
    if (intent.amount !== deposit.amount) {
      throw new PermanentWebhookError(
        `Deposit PaymentIntent ${intent.id} is ${intent.amount}, expected ${deposit.amount}`,
      );
    }

    // Deposits only ever leave AUTHORIZED here — CAPTURED / RELEASED /
    // REFUNDED are admin/job-driven and never clobbered by an event.
    let target: DepositStatus | null = null;
    if (
      intent.status === 'succeeded' &&
      deposit.holdStrategy === DepositHoldStrategy.CHARGE_AND_REFUND
    ) {
      target = DepositStatus.CHARGED;
    } else if (
      intent.status === 'canceled' ||
      (intent.status === 'requires_payment_method' && intent.last_payment_error)
    ) {
      target = DepositStatus.EXPIRED;
    }
    if (!target || deposit.status !== DepositStatus.AUTHORIZED) return;

    await this.prisma.deposit.updateMany({
      where: { id: deposit.id, status: DepositStatus.AUTHORIZED },
      data: { status: target },
    });
  }

  async syncRefund(stripeRefundId: string): Promise<void> {
    const refund = await this.stripe.refunds.retrieve(stripeRefundId);
    const local = await this.prisma.refund.findUnique({
      where: { stripeRefundId },
      include: { payment: { select: { currency: true } } },
    });
    if (!local) {
      // Either our own refund whose row is written right after the Stripe
      // call (retry fixes it), or a refund made outside the app (e.g. in
      // the Dashboard) — that ends in DEAD_LETTER for an admin to review.
      throw new Error(`No local Refund row for ${stripeRefundId}`);
    }
    const status = refund.status ?? 'pending';
    if (status === local.status) return;

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.refund.updateMany({
        where: { id: local.id, status: local.status },
        data: { status },
      });
      if (updated.count !== 1) {
        throw new Error(`Refund ${local.id} changed concurrently, retrying`);
      }
      if (REFUND_NOT_SENT.has(status) && !REFUND_NOT_SENT.has(local.status)) {
        await this.ledgerRepo.recordRefundReversal(
          local.id,
          local.amount,
          local.payment.currency,
          tx,
        );
      }
    });

    if (REFUND_NOT_SENT.has(status)) {
      this.logger.error(
        `ALERT: refund ${stripeRefundId} ${status} (${refund.failure_reason ?? 'no reason'}) — renter was not refunded`,
      );
    }
  }

  async syncDispute(disputeId: string): Promise<void> {
    const dispute = await this.stripe.disputes.retrieve(disputeId);
    const paymentIntentId =
      typeof dispute.payment_intent === 'string'
        ? dispute.payment_intent
        : dispute.payment_intent?.id;
    if (!paymentIntentId) return;

    const payment = await this.prisma.payment.findUnique({
      where: { stripePaymentIntentId: paymentIntentId },
    });
    if (!payment) {
      this.logger.warn(
        `Dispute ${disputeId} on PaymentIntent ${paymentIntentId} without a rental Payment (deposit or not ours)`,
      );
      return;
    }

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        disputeStatus: dispute.status,
        disputedAt: payment.disputedAt ?? new Date(dispute.created * 1000),
      },
    });

    // Freeze the payout while the bank dispute is open. Releasing it again
    // (dispute won) is an admin decision via PATCH /admin/payouts/:id/release.
    const held = await this.prisma.payment.updateMany({
      where: { id: payment.id, status: PaymentStatus.HELD },
      data: { status: PaymentStatus.ON_HOLD },
    });
    if (held.count === 1) {
      this.logger.warn(
        `Payout for booking ${payment.bookingId} put ON_HOLD: dispute ${disputeId} ${dispute.status}`,
      );
    } else if (
      payment.status === PaymentStatus.TRANSFERRED ||
      payment.status === PaymentStatus.RELEASING
    ) {
      this.logger.error(
        `ALERT: dispute ${disputeId} (${dispute.status}) on booking ${payment.bookingId} whose owner payout was already sent`,
      );
    }
  }

  // Connect: keeps the owner's payout capability current, so bookings and
  // payouts are gated on the real `transfers` capability state.
  async syncAccount(stripeAccountId: string): Promise<void> {
    const account = await this.stripe.accounts.retrieve(stripeAccountId);
    const updated = await this.prisma.stripeAccount.updateMany({
      where: { stripeAccountId },
      data: {
        chargesEnabled: account.charges_enabled ?? false,
        payoutsEnabled: account.payouts_enabled ?? false,
        transfersActive: account.capabilities?.transfers === 'active',
        requirementsDue: account.requirements?.currently_due ?? [],
      },
    });
    if (updated.count === 0) {
      this.logger.debug(
        `account.updated for unknown account ${stripeAccountId}`,
      );
    }
  }
}
