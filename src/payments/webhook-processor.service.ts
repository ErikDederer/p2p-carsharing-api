import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { WebhookEvent } from '@prisma/client';
import { WebhookEventsRepository } from './webhook-events.repository';
import { StripeSyncService } from './stripe-sync.service';
import { PermanentWebhookError } from './webhook-errors';

const LOCK_MS = 5 * 60 * 1000;
// A freshly received event is processed right away in-process; the retry
// job only takes it over if that hasn't happened within this window.
const FRESH_GRACE_MS = 60 * 1000;
const BATCH_SIZE = 50;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

// event.type -> which local state to re-sync from Stripe.
type Handler = (objectId: string) => Promise<void>;

@Injectable()
export class WebhookProcessorService implements OnModuleInit {
  private readonly logger = new Logger(WebhookProcessorService.name);
  private readonly handlers: Record<string, Handler>;

  constructor(
    private readonly repo: WebhookEventsRepository,
    private readonly sync: StripeSyncService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {
    const paymentIntent: Handler = (id) => this.sync.syncPaymentIntent(id);
    const refund: Handler = (id) => this.sync.syncRefund(id);
    const dispute: Handler = (id) => this.sync.syncDispute(id);
    this.handlers = {
      'payment_intent.succeeded': paymentIntent,
      'payment_intent.processing': paymentIntent,
      'payment_intent.payment_failed': paymentIntent,
      'payment_intent.canceled': paymentIntent,
      'payment_intent.amount_capturable_updated': paymentIntent,
      'refund.created': refund,
      'refund.updated': refund,
      'refund.failed': refund,
      'charge.dispute.created': dispute,
      'charge.dispute.updated': dispute,
      'charge.dispute.closed': dispute,
      'charge.dispute.funds_withdrawn': dispute,
      'charge.dispute.funds_reinstated': dispute,
      'account.updated': (id) => this.sync.syncAccount(id),
    };
  }

  // The event types the Stripe webhook endpoints should be subscribed to.
  get handledEventTypes(): string[] {
    return Object.keys(this.handlers);
  }

  onModuleInit() {
    const seconds = Number(
      this.config.get<string>('WEBHOOK_RETRY_INTERVAL_SECONDS', '60'),
    );
    const interval = setInterval(() => {
      this.processDue().catch((err) => {
        this.logger.error(
          `Webhook retry run crashed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, seconds * 1000);
    this.schedulerRegistry.addInterval('webhook-retry', interval);
  }

  private getMaxAttempts(): number {
    return Number(this.config.get<string>('WEBHOOK_MAX_ATTEMPTS', '12'));
  }

  // 1, 2, 4, ... minutes, capped at an hour.
  private backoffMs(attempts: number): number {
    return Math.min(2 ** Math.max(attempts - 1, 0) * 60 * 1000, MAX_BACKOFF_MS);
  }

  async processDue(now = new Date()): Promise<void> {
    const due = await this.repo.findDueIds(now, FRESH_GRACE_MS, BATCH_SIZE);
    // Sequential on purpose: events for the same object then never race
    // each other within one run; each failure is isolated per event.
    for (const { id } of due) {
      await this.process(id, now);
    }
  }

  // Never throws: the outcome is persisted on the row.
  async process(id: string, now = new Date()): Promise<void> {
    let event: WebhookEvent | null;
    try {
      event = await this.repo.claim(id, now, LOCK_MS);
    } catch (err) {
      this.logger.error(`Could not claim webhook event ${id}: ${String(err)}`);
      return;
    }
    if (!event) return; // processed elsewhere or not due

    const handler = this.handlers[event.type];
    try {
      if (handler && event.objectId) {
        await handler(event.objectId);
      } else {
        this.logger.debug(`No handler for ${event.type}, marking processed`);
      }
      await this.repo.markProcessed(event.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const permanent = err instanceof PermanentWebhookError;
      const exhausted = event.attempts >= this.getMaxAttempts();
      const nextAttemptAt =
        permanent || exhausted
          ? null
          : new Date(Date.now() + this.backoffMs(event.attempts));
      await this.repo
        .markFailed(event.id, message, nextAttemptAt)
        .catch((markErr) =>
          this.logger.error(
            `Could not record failure of webhook event ${event.id}: ${String(markErr)}`,
          ),
        );
      if (nextAttemptAt) {
        this.logger.warn(
          `Webhook ${event.stripeEventId} (${event.type}) attempt ${event.attempts} failed, retry at ${nextAttemptAt.toISOString()}: ${message}`,
        );
      } else {
        this.logger.error(
          `ALERT: webhook ${event.stripeEventId} (${event.type}) moved to DEAD_LETTER after ${event.attempts} attempt(s): ${message}`,
        );
      }
    }
  }
}
