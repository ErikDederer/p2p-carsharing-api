import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { StripeSyncService } from './stripe-sync.service';

const BATCH_SIZE = 50;
// Leave recent rows to the webhook path; only reconcile what has been
// sitting unsettled for a while.
const MIN_AGE_MS = 10 * 60 * 1000;

// Safety net for webhooks that never arrived (endpoint misconfigured,
// outage longer than Stripe's retry window): periodically compares
// unsettled payments and pending refunds with Stripe directly, using the
// same idempotent sync as the webhook handlers.
@Injectable()
export class PaymentReconciliationService implements OnModuleInit {
  private readonly logger = new Logger(PaymentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: StripeSyncService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  onModuleInit() {
    const minutes = Number(
      this.config.get<string>('PAYMENT_RECONCILE_INTERVAL_MINUTES', '10'),
    );
    const interval = setInterval(
      () => {
        this.run().catch((err) => {
          this.logger.error(
            `Reconciliation run crashed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      minutes * 60 * 1000,
    );
    this.schedulerRegistry.addInterval('payment-reconciliation', interval);
  }

  async run(now = new Date()): Promise<void> {
    const cutoff = new Date(now.getTime() - MIN_AGE_MS);

    // Oldest-checked first, then stamped — so unsettled rows rotate and a
    // few that never settle can't starve the rest.
    const payments = await this.prisma.payment.findMany({
      where: {
        status: { in: [PaymentStatus.CREATED, PaymentStatus.PROCESSING] },
        updatedAt: { lte: cutoff },
      },
      select: { id: true, stripePaymentIntentId: true },
      orderBy: [{ lastReconciledAt: { sort: 'asc', nulls: 'first' } }],
      take: BATCH_SIZE,
    });
    for (const payment of payments) {
      await this.sync
        .syncPaymentIntent(payment.stripePaymentIntentId)
        .catch((err) => this.logFailure(`payment ${payment.id}`, err));
      await this.prisma.payment
        .updateMany({
          where: { id: payment.id },
          data: { lastReconciledAt: now },
        })
        .catch((err) => this.logFailure(`payment ${payment.id} stamp`, err));
    }

    const refunds = await this.prisma.refund.findMany({
      where: {
        status: { in: ['pending', 'requires_action'] },
        stripeRefundId: { not: null },
        createdAt: { lte: cutoff },
      },
      select: { stripeRefundId: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH_SIZE,
    });
    for (const refund of refunds) {
      if (!refund.stripeRefundId) continue;
      await this.sync
        .syncRefund(refund.stripeRefundId)
        .catch((err) =>
          this.logFailure(`refund ${refund.stripeRefundId}`, err),
        );
    }
  }

  // Manual recovery for one booking (admin endpoint).
  async reconcileBooking(bookingId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
      include: { refunds: true },
    });
    const deposit = await this.prisma.deposit.findUnique({
      where: { bookingId },
    });
    if (payment) {
      await this.sync.syncPaymentIntent(payment.stripePaymentIntentId);
      for (const refund of payment.refunds) {
        if (refund.stripeRefundId) {
          await this.sync.syncRefund(refund.stripeRefundId);
        }
      }
    }
    if (deposit) {
      await this.sync.syncPaymentIntent(deposit.stripePaymentIntentId);
    }
    return {
      payment: await this.prisma.payment.findUnique({
        where: { bookingId },
        include: { refunds: true },
      }),
      deposit: await this.prisma.deposit.findUnique({ where: { bookingId } }),
    };
  }

  private logFailure(what: string, err: unknown) {
    this.logger.warn(
      `Reconciliation of ${what} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
