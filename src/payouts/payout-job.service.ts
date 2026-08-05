import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PaymentStatus, TransferStatus } from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsService } from 'src/deposits/deposits.service';
import { PayoutsRepository, ALREADY_CLAIMED } from './payouts.repository';

type DuePayment = Awaited<
  ReturnType<PayoutsRepository['findDuePayments']>
>[number];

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
    private readonly depositsService: DepositsService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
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

  private backoffElapsed(transferRecord: {
    attempts: number;
    updatedAt: Date;
  }): boolean {
    const backoffMs = Math.pow(2, transferRecord.attempts) * 60 * 1000;
    return Date.now() - transferRecord.updatedAt.getTime() >= backoffMs;
  }

  async run(): Promise<void> {
    const duePayments = await this.payoutsRepo.findDuePayments(new Date());
    const maxRetries = this.getMaxRetries();

    for (const payment of duePayments) {
      await this.processOne(payment, maxRetries).catch((err) => {
        this.logger.error(
          `Unexpected error processing payout for booking ${payment.bookingId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  private async processOne(
    payment: DuePayment,
    maxRetries: number,
  ): Promise<void> {
    const existingTransfer = payment.booking.transferRecord;
    let transferRecordId: string;
    let attempts: number;

    if (!existingTransfer) {
      const claimed = await this.payoutsRepo.claimNew({
        bookingId: payment.bookingId,
        amountOwner: payment.ownerAmount,
        amountPlatform: payment.platformFeeAmount,
      });
      if (claimed === ALREADY_CLAIMED) return;
      transferRecordId = claimed.id;
      attempts = claimed.attempts;
    } else {
      if (existingTransfer.status !== TransferStatus.FAILED) return;
      if (!this.backoffElapsed(existingTransfer)) return;
      const claimed = await this.payoutsRepo.claimRetry(existingTransfer.id);
      if (!claimed) return;
      transferRecordId = existingTransfer.id;
      attempts = existingTransfer.attempts + 1;
    }

    try {
      const ownerAccount = await this.prisma.stripeAccount.findUnique({
        where: { userId: payment.booking.car.ownerId },
      });
      if (!ownerAccount?.transfersActive) {
        throw new Error(
          `Owner ${payment.booking.car.ownerId} no longer has an active transfers capability`,
        );
      }

      const paymentIntent = await this.stripe.paymentIntents.retrieve(
        payment.stripePaymentIntentId,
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

      const transfer = await this.stripe.transfers.create(
        {
          amount: payment.ownerAmount,
          currency: payment.currency,
          destination: ownerAccount.stripeAccountId,
          source_transaction: chargeId,
          transfer_group: payment.bookingId,
        },
        {
          idempotencyKey: idempotencyKey(
            'payouts',
            'transfer',
            payment.bookingId,
          ),
        },
      );

      await this.prisma.$transaction(async (tx) => {
        await tx.transferRecord.update({
          where: { id: transferRecordId },
          data: {
            status: TransferStatus.SUCCEEDED,
            stripeTransferId: transfer.id,
            executedAt: new Date(),
          },
        });
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: PaymentStatus.TRANSFERRED, releasedAt: new Date() },
        });
        await this.ledgerRepo.recordRelease(
          payment.bookingId,
          payment.ownerAmount,
          payment.platformFeeAmount,
          payment.currency,
          tx,
        );
      });

      this.logger.log(
        `Payout succeeded for booking ${payment.bookingId}: transfer ${transfer.id}`,
      );

      // Deposit release rides along on the same "no open dispute" signal
      // as the payout itself — a held Payment (ON_HOLD) never reaches this
      // point at all. A failure here must not undo the payout above; it's
      // logged for manual follow-up rather than retried automatically
      // (unlike the payout, the deposit release has no attempts/backoff
      // tracking of its own yet).
      await this.depositsService.autoRelease(payment.bookingId).catch((err) => {
        this.logger.error(
          `Deposit auto-release failed for booking ${payment.bookingId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Payout failed for booking ${payment.bookingId} (attempt ${attempts}/${maxRetries}): ${message}`,
      );
      await this.payoutsRepo.markFailed(
        transferRecordId,
        attempts,
        maxRetries,
        message,
      );
      if (attempts >= maxRetries) {
        // TODO: wire up real alerting (Slack/PagerDuty/email) — out of
        // scope here, this is the hook where it belongs.
        this.logger.error(
          `ALERT: payout for booking ${payment.bookingId} moved to DEAD_LETTER after ${attempts} attempts`,
        );
      }
    }
  }
}
