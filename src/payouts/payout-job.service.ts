import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  NotificationType,
  PaymentStatus,
  TransferKind,
  TransferStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { NotificationsService } from 'src/notifications/notifications.service';
import {
  PayoutsRepository,
  ALREADY_CLAIMED,
  TransferWithBooking,
} from './payouts.repository';

// A PROCESSING transfer older than this is assumed to belong to a worker
// that died (deploy, crash) and is recovered.
const PROCESSING_LEASE_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

// Reads env at runtime (onModuleInit, after ConfigModule has loaded .env) —
// deliberately *not* a `@Cron(process.env.X)` decorator, whose argument
// would be evaluated at class-import time, before dotenv has run.
@Injectable()
export class PayoutJobService implements OnModuleInit {
  private readonly logger = new Logger(PayoutJobService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly payoutsRepo: PayoutsRepository,
    private readonly ledgerRepo: LedgerRepository,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    const minutes = Number(
      this.config.get<string>('PAYOUT_JOB_INTERVAL_MINUTES', '15'),
    );
    const interval = setInterval(
      () => {
        this.run().catch((err) => {
          this.logger.error(
            `Payout job run crashed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      minutes * 60 * 1000,
    );
    this.schedulerRegistry.addInterval('payout-job', interval);
  }

  private getMaxRetries(): number {
    return Number(this.config.get<string>('PAYOUT_MAX_RETRIES', '5'));
  }

  // 2, 4, 8 ... minutes after attempt 1, 2, 3 ..., capped at 6h.
  private nextAttemptAt(attempts: number, now: Date): Date {
    return new Date(
      now.getTime() + Math.min(2 ** attempts * 60 * 1000, MAX_BACKOFF_MS),
    );
  }

  async run(now = new Date()): Promise<void> {
    const staleBefore = new Date(now.getTime() - PROCESSING_LEASE_MS);

    for (const payment of await this.payoutsRepo.findDuePayments(now)) {
      const claimed = await this.payoutsRepo
        .claimNew({
          bookingId: payment.bookingId,
          amountOwner: payment.ownerAmount,
          amountPlatform: payment.platformFeeAmount,
        })
        .catch((err): typeof ALREADY_CLAIMED => {
          this.logger.error(
            `Could not claim payout ${payment.bookingId}: ${String(err)}`,
          );
          return ALREADY_CLAIMED;
        });
      if (claimed === ALREADY_CLAIMED) continue;
      await this.execute(claimed, now);
    }

    const retries = await this.payoutsRepo.findDueTransfers(now, staleBefore);
    for (const record of retries) {
      const wasStale = record.status === TransferStatus.PROCESSING;
      if (!(await this.payoutsRepo.claimRetry(record.id, now, staleBefore))) {
        continue;
      }
      await this.execute(
        { ...record, attempts: record.attempts + 1 },
        now,
        wasStale,
      );
    }
  }

  // Never throws: the outcome is persisted on the TransferRecord.
  private async execute(
    record: TransferWithBooking,
    now: Date,
    recoverStale = false,
  ): Promise<void> {
    const { booking } = record;
    const payment = booking.payment;
    try {
      if (!payment) throw new Error('Booking has no payment to pay out from');

      // A rental payout frozen meanwhile (admin hold / bank dispute) waits.
      if (
        record.kind === TransferKind.RENTAL_PAYOUT &&
        payment.status !== PaymentStatus.HELD
      ) {
        throw new Error(`Payment is ${payment.status}, payout paused`);
      }

      // A worker died after (maybe) creating the transfer: look for it
      // before creating one, since idempotency keys expire after 24h.
      const existing = recoverStale
        ? await this.findExistingTransfer(record)
        : null;

      const transfer =
        existing ??
        (await this.createTransfer(
          record,
          payment.stripePaymentIntentId,
          payment.currency,
        ));

      await this.prisma.$transaction(async (tx) => {
        await tx.transferRecord.update({
          where: { id: record.id },
          data: {
            status: TransferStatus.SUCCEEDED,
            stripeTransferId: transfer.id,
            executedAt: new Date(),
            lastError: null,
            nextAttemptAt: null,
          },
        });
        // The cancellation-fee share was already booked as owed to the
        // owner when the booking was cancelled.
        if (record.kind === TransferKind.RENTAL_PAYOUT) {
          await tx.payment.update({
            where: { id: payment.id },
            data: { status: PaymentStatus.TRANSFERRED, releasedAt: new Date() },
          });
          await this.ledgerRepo.recordRelease(
            booking.id,
            record.amountOwner,
            record.amountPlatform,
            payment.currency,
            tx,
          );
        }
      });

      this.logger.log(
        `Transfer ${record.kind} succeeded for booking ${booking.id}: ${transfer.id}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const maxRetries = this.getMaxRetries();
      this.logger.error(
        `Transfer ${record.kind} failed for booking ${booking.id} (attempt ${record.attempts}/${maxRetries}): ${message}`,
      );
      await this.payoutsRepo
        .markFailed(
          record.id,
          record.attempts,
          maxRetries,
          message,
          this.nextAttemptAt(record.attempts, now),
        )
        .catch((markErr) =>
          this.logger.error(
            `Could not record transfer failure: ${String(markErr)}`,
          ),
        );
      if (record.attempts >= maxRetries) {
        // TODO: wire up real alerting (Slack/PagerDuty/email) — out of
        // scope here, this is the hook where it belongs. The amount stays
        // owed to the owner (TransferRecord.amountOwner) until an admin
        // retries it via POST /admin/payouts/:bookingId/retry.
        this.logger.error(
          `ALERT: transfer for booking ${booking.id} moved to DEAD_LETTER after ${record.attempts} attempts; ${record.amountOwner} still owed to the owner`,
        );
        await this.notifications
          .enqueue({
            userId: booking.car.ownerId,
            type: NotificationType.PAYOUT_FAILED,
            dedupeKey: `payout-failed:${record.id}:${record.attempts}`,
            payload: { amountCents: record.amountOwner },
          })
          .catch((e) =>
            this.logger.error(`Could not enqueue payout notice: ${String(e)}`),
          );
      }
    }
  }

  private async createTransfer(
    record: TransferWithBooking,
    paymentIntentId: string,
    currency: string,
  ): Promise<Stripe.Transfer> {
    const ownerAccount = await this.prisma.stripeAccount.findUnique({
      where: { userId: record.booking.car.ownerId },
    });
    if (!ownerAccount?.transfersActive) {
      throw new Error(
        `Owner ${record.booking.car.ownerId} has no active transfers capability`,
      );
    }

    const paymentIntent = await this.stripe.paymentIntents.retrieve(
      paymentIntentId,
      { expand: ['latest_charge'] },
    );
    const chargeId =
      typeof paymentIntent.latest_charge === 'string'
        ? paymentIntent.latest_charge
        : paymentIntent.latest_charge?.id;
    if (!chargeId) {
      throw new Error(
        'PaymentIntent has no charge to source the transfer from',
      );
    }

    const [domain, operation] =
      record.kind === TransferKind.RENTAL_PAYOUT
        ? ['payouts', 'transfer']
        : ['cancellation-fee', 'transfer'];
    return this.stripe.transfers.create(
      {
        amount: record.amountOwner,
        currency,
        destination: ownerAccount.stripeAccountId,
        source_transaction: chargeId,
        transfer_group: record.bookingId,
        metadata: { transferRecordId: record.id, kind: record.kind },
      },
      { idempotencyKey: idempotencyKey(domain, operation, record.bookingId) },
    );
  }

  private async findExistingTransfer(record: TransferWithBooking) {
    const transfers = await this.stripe.transfers.list({
      transfer_group: record.bookingId,
      limit: 10,
    });
    return (
      transfers.data.find(
        (t) =>
          t.metadata?.transferRecordId === record.id ||
          (t.amount === record.amountOwner && !t.reversed),
      ) ?? null
    );
  }
}
