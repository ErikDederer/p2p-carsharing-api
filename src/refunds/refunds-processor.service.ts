import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';

export const REFUND_REQUESTED = 'requested';
const LOCK_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 50;
const NOT_SENT = new Set(['failed', 'canceled']);

// Submits refunds recorded as "requested" to Stripe. The row exists before
// the Stripe call, so a crash, timeout or Stripe outage only delays a
// refund — it is retried until Stripe accepts it, never lost or doubled:
//  - the idempotency key is derived from the row id;
//  - after a crash (attempts > 1) Stripe is first searched for a refund
//    already carrying this row's id in metadata (keys expire after 24h).
@Injectable()
export class RefundsProcessor implements OnModuleInit {
  private readonly logger = new Logger(RefundsProcessor.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly prisma: PrismaService,
    private readonly ledgerRepo: LedgerRepository,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  onModuleInit() {
    const minutes = Number(
      this.config.get<string>('REFUND_RETRY_INTERVAL_MINUTES', '2'),
    );
    const interval = setInterval(
      () => {
        this.processDue().catch((err) => {
          this.logger.error(
            `Refund retry run crashed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      minutes * 60 * 1000,
    );
    this.schedulerRegistry.addInterval('refund-retry', interval);
  }

  async processDue(now = new Date()): Promise<void> {
    const due = await this.prisma.refund.findMany({
      where: {
        status: REFUND_REQUESTED,
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
          { OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH_SIZE,
    });
    for (const { id } of due) {
      await this.process(id, now);
    }
  }

  // Never throws: failures are stored on the row and retried.
  async process(refundId: string, now = new Date()): Promise<void> {
    const claimed = await this.prisma.refund.updateMany({
      where: {
        id: refundId,
        status: REFUND_REQUESTED,
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      data: {
        lockedUntil: new Date(now.getTime() + LOCK_MS),
        attempts: { increment: 1 },
      },
    });
    if (claimed.count !== 1) return;

    const refund = await this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: { payment: true },
    });

    try {
      const stripeRefund =
        (refund.attempts > 1
          ? await this.findSubmitted(
              refund.payment.stripePaymentIntentId,
              refund.id,
            )
          : null) ??
        (await this.stripe.refunds.create(
          {
            payment_intent: refund.payment.stripePaymentIntentId,
            amount: refund.amount,
            metadata: {
              refundId: refund.id,
              bookingId: refund.payment.bookingId,
              reason: refund.reason,
            },
          },
          { idempotencyKey: idempotencyKey('refunds', 'create', refund.id) },
        ));

      const status = stripeRefund.status ?? 'pending';
      await this.prisma.$transaction(async (tx) => {
        const updated = await tx.refund.updateMany({
          where: { id: refund.id, status: REFUND_REQUESTED },
          data: {
            stripeRefundId: stripeRefund.id,
            status,
            lockedUntil: null,
            lastError: null,
            nextAttemptAt: null,
          },
        });
        if (updated.count !== 1) return;
        // Money leaves escrow once Stripe accepted the refund; a later
        // failure is reversed by StripeSyncService.
        await this.ledgerRepo.recordRefund(
          refund.id,
          refund.amount,
          refund.payment.currency,
          tx,
        );
        if (NOT_SENT.has(status)) {
          await this.ledgerRepo.recordRefundReversal(
            refund.id,
            refund.amount,
            refund.payment.currency,
            tx,
          );
        }
      });
      if (NOT_SENT.has(status)) {
        this.logger.error(
          `ALERT: refund ${stripeRefund.id} for booking ${refund.payment.bookingId} was ${status} immediately`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const backoff = Math.min(
        2 ** Math.max(refund.attempts - 1, 0) * 60 * 1000,
        MAX_BACKOFF_MS,
      );
      await this.prisma.refund
        .update({
          where: { id: refund.id },
          data: {
            lastError: message.slice(0, 2000),
            lockedUntil: null,
            nextAttemptAt: new Date(Date.now() + backoff),
          },
        })
        .catch((e) =>
          this.logger.error(`Could not record refund failure: ${String(e)}`),
        );
      const level = refund.attempts >= 10 ? 'error' : 'warn';
      this.logger[level](
        `${level === 'error' ? 'ALERT: ' : ''}refund ${refund.id} attempt ${refund.attempts} failed: ${message}`,
      );
    }
  }

  private async findSubmitted(paymentIntentId: string, refundId: string) {
    const existing = await this.stripe.refunds.list({
      payment_intent: paymentIntentId,
      limit: 100,
    });
    return existing.data.find((r) => r.metadata?.refundId === refundId) ?? null;
  }
}
