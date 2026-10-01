import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebhookEventStatus } from '@prisma/client';
import Stripe from 'stripe';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { WebhookEventsRepository } from './webhook-events.repository';
import { WebhookProcessorService } from './webhook-processor.service';

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly config: ConfigService,
    private readonly webhookEventsRepo: WebhookEventsRepository,
    private readonly processor: WebhookProcessorService,
  ) {}

  // The signature is computed over the exact bytes Stripe sent, so this
  // must get the raw body (main.ts: rawBody: true). Two endpoints can
  // point here: the platform one and the Connect one ("events on connected
  // accounts", e.g. account.updated) — each has its own signing secret.
  verifyAndParse(rawBody: Buffer, signature: string): Stripe.Event {
    const secrets = [
      this.config.getOrThrow<string>('STRIPE_WEBHOOK_SECRET'),
      this.config.get<string>('STRIPE_CONNECT_WEBHOOK_SECRET'),
    ].filter((s): s is string => !!s);

    let lastError: unknown;
    for (const secret of secrets) {
      try {
        return this.stripe.webhooks.constructEvent(rawBody, signature, secret);
      } catch (err) {
        lastError = err;
      }
    }
    const message =
      lastError instanceof Error ? lastError.message : 'unknown error';
    throw new BadRequestException(
      `Invalid Stripe webhook signature: ${message}`,
    );
  }

  // Receiving and applying are separate steps. The event is durably stored
  // first; only then do we answer 2xx — if storing fails, the error turns
  // into a 5xx and Stripe redelivers. Applying it happens right after the
  // response (and, on failure, from the retry job with backoff), so a
  // processing error can never make us lose the event.
  async handle(
    event: Stripe.Event,
  ): Promise<{ received: true; duplicate?: true }> {
    const object = event.data?.object as { id?: string } | undefined;
    const recorded = await this.webhookEventsRepo.recordOnce({
      stripeEventId: event.id,
      type: event.type,
      account: event.account ?? null,
      objectId: object?.id ?? null,
      payload: event,
    });

    if (recorded.status !== WebhookEventStatus.PROCESSED) {
      // A redelivery of an event that failed before is a free retry
      // (Stripe's own retries or "Resend" from the Dashboard).
      setImmediate(() => void this.processor.process(recorded.id));
    }

    if (recorded.duplicate) {
      this.logger.log(
        `Duplicate webhook delivery: ${event.id} (${event.type}, ${recorded.status})`,
      );
      return { received: true, duplicate: true };
    }
    return { received: true };
  }
}
