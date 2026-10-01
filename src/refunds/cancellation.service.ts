import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingActor,
  BookingStatus,
  CancellationPolicy,
  PaymentStatus,
  TransferStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { splitByBps } from 'src/payments/fee-calculator';
import { calculateRefundAmount } from 'src/payments/cancellation-policy';
import { RefundsRepository } from './refunds.repository';
import { DepositsService } from 'src/deposits/deposits.service';

@Injectable()
export class CancellationService {
  private readonly logger = new Logger(CancellationService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly prisma: PrismaService,
    private readonly ledgerRepo: LedgerRepository,
    private readonly refundsRepo: RefundsRepository,
    private readonly config: ConfigService,
    private readonly depositsService: DepositsService,
  ) {}

  // A cancelled booking never keeps the renter's deposit: release / refund
  // it now; if Stripe fails, DepositReleaseService retries it.
  private async releaseDeposit(bookingId: string) {
    await this.depositsService
      .releaseNow(bookingId)
      .catch((err) =>
        this.logger.error(
          `Deposit release after cancelling booking ${bookingId} failed, will retry: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  private getCancellationFeeOwnerShareBps(): number {
    return Number(
      this.config.get<string>('CANCELLATION_FEE_OWNER_SHARE_BPS', '5000'),
    );
  }

  // Attempts to pay the owner their share of a forfeited cancellation fee.
  // Returns the transfer id on success, or null if it couldn't be sent
  // (no active transfers capability, no charge to source from, or the
  // Stripe call itself failed) — the caller then keeps the whole forfeited
  // amount as platform revenue rather than losing track of half of it.
  private async tryTransferOwnerShare(
    bookingId: string,
    ownerId: string,
    ownerShare: number,
    stripePaymentIntentId: string,
    currency: string,
  ): Promise<string | null> {
    const ownerAccount = await this.prisma.stripeAccount.findUnique({
      where: { userId: ownerId },
    });
    if (!ownerAccount?.transfersActive) {
      this.logger.warn(
        `Cancellation-fee transfer skipped for booking ${bookingId}: owner has no active transfers capability`,
      );
      return null;
    }

    try {
      const paymentIntent = await this.stripe.paymentIntents.retrieve(
        stripePaymentIntentId,
        { expand: ['latest_charge'] },
      );
      const chargeId =
        typeof paymentIntent.latest_charge === 'string'
          ? paymentIntent.latest_charge
          : paymentIntent.latest_charge?.id;
      if (!chargeId) {
        this.logger.warn(
          `Cancellation-fee transfer skipped for booking ${bookingId}: no charge to source from`,
        );
        return null;
      }

      const transfer = await this.stripe.transfers.create(
        {
          amount: ownerShare,
          currency,
          destination: ownerAccount.stripeAccountId,
          source_transaction: chargeId,
          transfer_group: bookingId,
        },
        {
          idempotencyKey: idempotencyKey(
            'cancellation-fee',
            'transfer',
            bookingId,
          ),
        },
      );
      return transfer.id;
    } catch (err) {
      this.logger.error(
        `Cancellation-fee transfer failed for booking ${bookingId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  // Cancels a booking, refunding the renter per the car's cancellation
  // policy. Any forfeited (non-refunded) amount is split between owner and
  // platform (CANCELLATION_FEE_OWNER_SHARE_BPS) — separate from the normal
  // 75/25 rental split, since the car was never actually handed over.
  //
  // `terms.cancellationPolicy` is the policy snapshotted on the booking, and
  // `initiator` who cancelled — both are recorded on the booking.
  async cancelWithRefund(
    bookingId: string,
    terms: { ownerId: string; cancellationPolicy: CancellationPolicy },
    startAt: Date,
    initiator: BookingActor,
  ) {
    const car = terms;
    const cancelledAt = new Date();
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });

    // Nothing was ever captured (or it already settled some other way) —
    // just cancel, there's no money to move. Conditional on the booking
    // still being cancellable, so a concurrent confirm/handover wins cleanly.
    if (!payment || payment.status !== PaymentStatus.HELD) {
      await this.prisma.booking.updateMany({
        where: {
          id: bookingId,
          bookingStatus: {
            in: [BookingStatus.PENDING, BookingStatus.CONFIRMED],
          },
        },
        data: {
          bookingStatus: BookingStatus.CANCELLED,
          cancelledAt,
          cancelledBy: initiator,
        },
      });
      const booking = await this.prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
      });
      if (booking.bookingStatus === BookingStatus.CANCELLED) {
        await this.releaseDeposit(bookingId);
      }
      return booking;
    }

    const refundAmount = calculateRefundAmount(
      car.cancellationPolicy,
      new Date(),
      startAt,
      payment.amountTotal,
    );
    const forfeitedAmount = payment.amountTotal - refundAmount;

    let stripeRefund: Stripe.Refund | null = null;
    if (refundAmount > 0) {
      stripeRefund = await this.stripe.refunds.create(
        { payment_intent: payment.stripePaymentIntentId, amount: refundAmount },
        { idempotencyKey: idempotencyKey('refunds', 'cancel', bookingId) },
      );
    }

    let ownerShare = 0;
    let platformShare = 0;
    let transferId: string | null = null;
    if (forfeitedAmount > 0) {
      const split = splitByBps(
        forfeitedAmount,
        this.getCancellationFeeOwnerShareBps(),
      );
      if (split.first > 0) {
        transferId = await this.tryTransferOwnerShare(
          bookingId,
          car.ownerId,
          split.first,
          payment.stripePaymentIntentId,
          payment.currency,
        );
      }
      if (transferId) {
        ownerShare = split.first;
        platformShare = split.second;
      } else {
        // Owner couldn't be paid — keep the whole forfeited amount as
        // platform revenue rather than stranding half of it unaccounted.
        platformShare = forfeitedAmount;
      }
    }

    const newStatus =
      refundAmount === payment.amountTotal
        ? PaymentStatus.REFUNDED
        : refundAmount === 0
          ? PaymentStatus.TRANSFERRED
          : PaymentStatus.PARTIALLY_REFUNDED;

    const cancelled = await this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.update({
        where: { id: bookingId },
        data: {
          bookingStatus: BookingStatus.CANCELLED,
          cancelledAt,
          cancelledBy: initiator,
        },
      });

      await tx.payment.update({
        where: { id: payment.id },
        data: { status: newStatus },
      });

      if (refundAmount > 0 && stripeRefund) {
        const refund = await this.refundsRepo.create(
          {
            paymentId: payment.id,
            amount: refundAmount,
            reason: 'booking_cancelled',
            stripeRefundId: stripeRefund.id,
            status: stripeRefund.status ?? 'succeeded',
          },
          tx,
        );
        await this.ledgerRepo.recordRefund(
          refund.id,
          refundAmount,
          payment.currency,
          tx,
        );
      }

      if (forfeitedAmount > 0) {
        if (transferId) {
          await tx.transferRecord.create({
            data: {
              bookingId,
              stripeTransferId: transferId,
              amountOwner: ownerShare,
              amountPlatform: platformShare,
              status: TransferStatus.SUCCEEDED,
              attempts: 1,
              executedAt: new Date(),
            },
          });
        }
        await this.ledgerRepo.recordRelease(
          bookingId,
          ownerShare,
          platformShare,
          payment.currency,
          tx,
        );
      }

      return booking;
    });

    await this.releaseDeposit(bookingId);
    return cancelled;
  }
}
