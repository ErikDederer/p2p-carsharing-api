import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  BookingStatus,
  Deposit,
  DepositActionType,
  DepositHoldStrategy,
  DepositStatus,
  NotificationType,
  PaymentStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { CancellationService } from 'src/refunds/cancellation.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { bookingSummary } from 'src/notifications/notification-templates';
import { resolvePaymentTransition } from './payment-state-machine';
import { PermanentWebhookError } from './webhook-errors';

// Refund states in which the money did not (and will not) leave the
// platform.
const REFUND_NOT_SENT = new Set(['failed', 'canceled']);

// Audit entry written for each deposit state a Stripe event can cause.
const DEPOSIT_ACTION_FOR: Record<DepositStatus, DepositActionType> = {
  [DepositStatus.PENDING]: DepositActionType.FAILED,
  [DepositStatus.AUTHORIZED]: DepositActionType.AUTHORIZED,
  [DepositStatus.CHARGED]: DepositActionType.CHARGED,
  [DepositStatus.FAILED]: DepositActionType.FAILED,
  [DepositStatus.CANCELED]: DepositActionType.CANCELED,
  [DepositStatus.EXPIRED]: DepositActionType.EXPIRED,
  [DepositStatus.CAPTURED]: DepositActionType.CAPTURED,
  [DepositStatus.RELEASED]: DepositActionType.RELEASED,
  [DepositStatus.REFUNDED]: DepositActionType.REFUNDED,
};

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
    private readonly cancellationService: CancellationService,
    private readonly notifications: NotificationsService,
  ) {}

  async syncPaymentIntent(paymentIntentId: string): Promise<void> {
    // latest_charge carries the authorization expiry (capture_before)
    const intent = await this.stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge'],
    });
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
        const booking = await tx.booking.findUniqueOrThrow({
          where: { id: payment.bookingId },
          include: { car: true },
        });
        if (PAYABLE_BOOKING_STATUSES.includes(booking.bookingStatus)) {
          await this.notifications.enqueue(
            [booking.renterId, booking.car.ownerId].map((userId) => ({
              userId,
              type: NotificationType.BOOKING_PAID,
              dedupeKey: `booking-paid:${payment.id}:${userId}`,
              payload: {
                ...bookingSummary(booking, booking.car),
                amountCents: payment.amountTotal,
              },
            })),
            tx,
          );
        }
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
        // Paid after the booking was cancelled/expired (the renter was
        // mid-payment). The capture is booked above; refund it in full.
        await this.cancellationService.refundLatePayment(payment.id);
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

    const target = this.depositTargetStatus(deposit, intent);
    if (!target || target === deposit.status) return;

    // Release/capture of this deposit is in flight (DepositsService holds a
    // short lock) — let it finish, then re-evaluate.
    if (deposit.lockedUntil && deposit.lockedUntil > new Date()) {
      throw new Error(`Deposit ${deposit.id} is locked, retrying`);
    }

    const charge =
      typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
    const captureBefore = charge?.payment_method_details?.card?.capture_before;

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deposit.updateMany({
        where: { id: deposit.id, status: deposit.status },
        data: {
          status: target,
          ...(target === DepositStatus.AUTHORIZED && captureBefore
            ? { authorizationExpiresAt: new Date(captureBefore * 1000) }
            : {}),
        },
      });
      if (updated.count !== 1) {
        throw new Error(`Deposit ${deposit.id} changed concurrently, retrying`);
      }
      if (target === DepositStatus.CHARGED) {
        await this.ledgerRepo.recordDepositHeld(
          deposit.id,
          deposit.amount,
          intent.currency,
          tx,
        );
      }
      await tx.depositAction.create({
        data: {
          depositId: deposit.id,
          type: DEPOSIT_ACTION_FOR[target],
          amount: deposit.amount,
          stripeObjectId: intent.id,
        },
      });
    });

    if (target === DepositStatus.EXPIRED) {
      this.logger.error(
        `ALERT: deposit ${deposit.id} authorization ended before it was released (booking ${deposit.bookingId})`,
      );
    }
  }

  // Forward-only mapping of the PaymentIntent state onto the deposit.
  // RELEASED / REFUNDED / CAPTURED are set by DepositsService itself and
  // never overwritten from here.
  private depositTargetStatus(
    deposit: Deposit,
    intent: Stripe.PaymentIntent,
  ): DepositStatus | null {
    const awaitingConfirmation =
      deposit.status === DepositStatus.PENDING ||
      deposit.status === DepositStatus.FAILED;

    switch (intent.status) {
      case 'requires_capture':
        return awaitingConfirmation ? DepositStatus.AUTHORIZED : null;
      case 'succeeded':
        return awaitingConfirmation &&
          deposit.holdStrategy === DepositHoldStrategy.CHARGE_AND_REFUND
          ? DepositStatus.CHARGED
          : null;
      case 'requires_payment_method':
        return deposit.status === DepositStatus.PENDING &&
          intent.last_payment_error
          ? DepositStatus.FAILED
          : null;
      case 'canceled':
        if (awaitingConfirmation) return DepositStatus.CANCELED;
        // A hold that disappears without us releasing it = it lapsed
        return deposit.status === DepositStatus.AUTHORIZED
          ? DepositStatus.EXPIRED
          : null;
      default:
        return null;
    }
  }

  async syncRefund(stripeRefundId: string): Promise<void> {
    const refund = await this.stripe.refunds.retrieve(stripeRefundId);
    const local = await this.prisma.refund.findUnique({
      where: { stripeRefundId },
      include: {
        payment: {
          select: { currency: true, booking: { select: { renterId: true } } },
        },
      },
    });
    if (!local && refund.metadata?.refundId) {
      // Our own refund whose Stripe id isn't stored yet (RefundsProcessor
      // is between the Stripe call and the DB update) — retry shortly.
      const pending = await this.prisma.refund.findUnique({
        where: { id: refund.metadata.refundId },
      });
      if (pending) {
        throw new Error(`Refund ${pending.id} is still being submitted`);
      }
    }
    if (!local) {
      const paymentIntentId =
        typeof refund.payment_intent === 'string'
          ? refund.payment_intent
          : refund.payment_intent?.id;
      const deposit = paymentIntentId
        ? await this.prisma.deposit.findUnique({
            where: { stripePaymentIntentId: paymentIntentId },
          })
        : null;
      if (deposit) {
        await this.syncDepositRefund(refund, deposit);
        return;
      }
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
      if (status === 'succeeded' || REFUND_NOT_SENT.has(status)) {
        await this.notifications.enqueue(
          {
            userId: local.payment.booking.renterId,
            type:
              status === 'succeeded'
                ? NotificationType.REFUND_SUCCEEDED
                : NotificationType.REFUND_FAILED,
            dedupeKey: `refund-${status}:${local.id}`,
            payload: { amountCents: local.amount },
          },
          tx,
        );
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

  // Deposit refunds aren't Refund rows (those belong to the rental
  // Payment). A failed deposit refund puts the deposit back to CHARGED and
  // re-schedules the release, so the renter still gets the money back.
  private async syncDepositRefund(refund: Stripe.Refund, deposit: Deposit) {
    const status = refund.status ?? 'pending';
    if (!REFUND_NOT_SENT.has(status)) return;
    if (deposit.status !== DepositStatus.REFUNDED) {
      this.logger.error(
        `ALERT: partial deposit refund ${refund.id} ${status} for deposit ${deposit.id} (${deposit.status}) — renter not refunded`,
      );
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      const reverted = await tx.deposit.updateMany({
        where: { id: deposit.id, status: DepositStatus.REFUNDED },
        data: {
          status: DepositStatus.CHARGED,
          releaseDueAt: new Date(),
          releasedAt: null,
          lastError: `Refund ${refund.id} ${status}: ${refund.failure_reason ?? 'unknown'}`,
        },
      });
      if (reverted.count !== 1) return;
      await this.ledgerRepo.recordDepositHeld(
        deposit.id,
        deposit.amount,
        refund.currency,
        tx,
      );
      await tx.depositAction.create({
        data: {
          depositId: deposit.id,
          type: DepositActionType.RELEASE_FAILED,
          amount: deposit.amount,
          reason: `refund ${status}`,
          stripeObjectId: refund.id,
        },
      });
    });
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
