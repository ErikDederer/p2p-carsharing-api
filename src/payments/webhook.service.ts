import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DepositStatus, PaymentStatus } from '@prisma/client';
import Stripe from 'stripe';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { PaymentsRepository } from './payments.repository';
import {
  WebhookEventsRepository,
  DUPLICATE_EVENT,
} from './webhook-events.repository';
import { resolvePaymentTransition } from './payment-state-machine';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsRepository } from 'src/deposits/deposits.repository';

// A single PaymentIntent event type is shared by both the main rental
// Payment and an optional Deposit — metadata.kind on the PaymentIntent
// (set at creation, see PaymentsService/DepositsService) tells them apart.
const HANDLED_EVENT_TYPES = new Set([
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.canceled',
]);

// event.type -> the Payment state this event asks us to move to.
const PAYMENT_INTENT_TARGET_STATUS: Partial<Record<string, PaymentStatus>> = {
  'payment_intent.succeeded': PaymentStatus.HELD,
  'payment_intent.payment_failed': PaymentStatus.FAILED,
  'payment_intent.canceled': PaymentStatus.CANCELED,
};

// event.type -> the Deposit state this event asks us to move to. Mostly
// relevant to the CHARGE_AND_REFUND strategy (an AUTH_HOLD PaymentIntent
// goes to requires_capture, not succeeded, until explicitly captured).
const DEPOSIT_INTENT_TARGET_STATUS: Partial<Record<string, DepositStatus>> = {
  'payment_intent.succeeded': DepositStatus.CHARGED,
  'payment_intent.payment_failed': DepositStatus.EXPIRED,
  'payment_intent.canceled': DepositStatus.EXPIRED,
};

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly config: ConfigService,
    private readonly webhookEventsRepo: WebhookEventsRepository,
    private readonly paymentsRepo: PaymentsRepository,
    private readonly ledgerRepo: LedgerRepository,
    private readonly depositsRepo: DepositsRepository,
  ) {}

  verifyAndParse(rawBody: Buffer, signature: string): Stripe.Event {
    const secret = this.config.getOrThrow<string>('STRIPE_WEBHOOK_SECRET');
    try {
      return this.stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      throw new BadRequestException(
        `Invalid Stripe webhook signature: ${message}`,
      );
    }
  }

  // Always durably records the event first (dedup key), then processes it.
  // A processing failure is logged onto the event row rather than turned
  // into a non-2xx response — we've already recorded receipt, so asking
  // Stripe to redeliver would just repeat the same failure.
  async handle(
    event: Stripe.Event,
  ): Promise<{ received: true; duplicate?: true }> {
    const recorded = await this.webhookEventsRepo.recordOnce({
      stripeEventId: event.id,
      type: event.type,
      payload: event,
    });

    if (recorded === DUPLICATE_EVENT) {
      this.logger.log(
        `Duplicate webhook delivery ignored: ${event.id} (${event.type})`,
      );
      return { received: true, duplicate: true };
    }

    try {
      await this.process(event);
      await this.webhookEventsRepo.markProcessed(recorded.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      this.logger.error(
        `Failed to process webhook ${event.id} (${event.type}): ${message}`,
      );
      await this.webhookEventsRepo.markProcessed(recorded.id, message);
    }

    return { received: true };
  }

  private async process(event: Stripe.Event): Promise<void> {
    if (!HANDLED_EVENT_TYPES.has(event.type)) {
      this.logger.debug(`Ignoring unhandled event type: ${event.type}`);
      return;
    }

    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const bookingId = paymentIntent.metadata?.bookingId;
    if (!bookingId) {
      this.logger.warn(
        `PaymentIntent ${paymentIntent.id} has no bookingId in metadata, skipping`,
      );
      return;
    }

    if (paymentIntent.metadata?.kind === 'deposit') {
      await this.processDeposit(event.type, bookingId);
      return;
    }

    await this.processPayment(event.type, bookingId);
  }

  private async processPayment(
    eventType: string,
    bookingId: string,
  ): Promise<void> {
    const targetStatus = PAYMENT_INTENT_TARGET_STATUS[eventType];
    if (!targetStatus) return;

    const payment = await this.paymentsRepo.findByBookingId(bookingId);
    if (!payment) {
      this.logger.warn(
        `No Payment row found for booking ${bookingId}, skipping`,
      );
      return;
    }

    const decision = resolvePaymentTransition(payment.status, targetStatus);
    if (!decision.apply) {
      this.logger.debug(`Payment ${payment.id}: ${decision.reason}`);
      return;
    }

    await this.paymentsRepo.updateStatus(
      payment.id,
      decision.nextStatus,
      decision.nextStatus === PaymentStatus.HELD
        ? { capturedAt: new Date() }
        : {},
    );

    // Funds landed on the platform balance — record it in the append-only
    // ledger. Safe to do exactly once here: this method only runs for a
    // freshly-recorded (non-duplicate) WebhookEvent, and the state machine
    // above already rejected an out-of-order/repeat HELD transition.
    if (decision.nextStatus === PaymentStatus.HELD) {
      await this.ledgerRepo.recordCapture(
        payment.id,
        payment.amountTotal,
        payment.currency,
      );
    }
  }

  private async processDeposit(
    eventType: string,
    bookingId: string,
  ): Promise<void> {
    const targetStatus = DEPOSIT_INTENT_TARGET_STATUS[eventType];
    if (!targetStatus) return;

    const deposit = await this.depositsRepo.findByBookingId(bookingId);
    if (!deposit) {
      this.logger.warn(
        `No Deposit row found for booking ${bookingId}, skipping`,
      );
      return;
    }

    // Deposits only ever leave AUTHORIZED via a webhook — CAPTURED/
    // RELEASED/REFUNDED are admin/job-driven and must never be clobbered
    // by a redelivered or out-of-order event.
    if (deposit.status !== DepositStatus.AUTHORIZED) {
      this.logger.debug(
        `Deposit ${deposit.id} already ${deposit.status}, ignoring ${eventType}`,
      );
      return;
    }

    await this.depositsRepo.updateStatus(deposit.id, targetStatus);
  }
}
