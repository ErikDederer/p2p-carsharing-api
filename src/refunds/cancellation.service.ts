import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Booking,
  BookingActor,
  BookingStatus,
  CancellationPolicy,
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
import { ERROR_CODES } from 'src/common/errors/error-codes';
import { DepositsService } from 'src/deposits/deposits.service';
import { settleCancellation } from './cancellation-settlement';
import { RefundsProcessor } from './refunds-processor.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { bookingSummary } from 'src/notifications/notification-templates';

// Payment states in which the PaymentIntent may still be paid — cancelling
// the booking must cancel it at Stripe too.
const OPEN_PAYMENT_STATUSES: PaymentStatus[] = [
  PaymentStatus.CREATED,
  PaymentStatus.FAILED,
  PaymentStatus.PROCESSING,
];

// Bookings in which a captured payment is legitimate.
const PAYABLE_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.CONFIRMED,
  BookingStatus.IN_PROGRESS,
  BookingStatus.COMPLETED,
];

type Outcome = {
  booking: Booking;
  cancelled: boolean;
  refundIds: string[];
  openIntentId: string | null;
};

@Injectable()
export class CancellationService {
  private readonly logger = new Logger(CancellationService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly prisma: PrismaService,
    private readonly ledgerRepo: LedgerRepository,
    private readonly config: ConfigService,
    private readonly depositsService: DepositsService,
    private readonly refundsProcessor: RefundsProcessor,
    private readonly notifications: NotificationsService,
  ) {}

  private getCancellationFeeOwnerShareBps(): number {
    return Number(
      this.config.get<string>('CANCELLATION_FEE_OWNER_SHARE_BPS', '5000'),
    );
  }

  // Cancels a booking. One transaction atomically claims the cancellation
  // (only one of several concurrent cancels wins) and records every money
  // consequence: the refund to the renter (status "requested"), the
  // owner's share of a forfeited fee as an owed transfer, and the ledger.
  // Stripe is called only after commit, by processors that retry — so a
  // Stripe error never leaves a cancelled booking with an unrecorded
  // refund, and a repeated call never refunds twice.
  async cancelWithRefund(
    bookingId: string,
    terms: { ownerId: string; cancellationPolicy: CancellationPolicy },
    startAt: Date,
    initiator: BookingActor,
  ): Promise<Booking> {
    const now = new Date();
    const outcome = await this.prisma.$transaction(
      async (tx): Promise<Outcome> => {
        const claimed = await tx.booking.updateMany({
          where: {
            id: bookingId,
            bookingStatus: {
              in: [BookingStatus.PENDING, BookingStatus.CONFIRMED],
            },
          },
          data: {
            bookingStatus: BookingStatus.CANCELLED,
            cancelledAt: now,
            cancelledBy: initiator,
          },
        });
        const booking = await tx.booking.findUniqueOrThrow({
          where: { id: bookingId },
        });
        if (claimed.count !== 1) {
          return {
            booking,
            cancelled: false,
            refundIds: [],
            openIntentId: null,
          };
        }

        // The other party learns about it (both, when admin/system cancels)
        const car = await tx.car.findUniqueOrThrow({
          where: { id: booking.carId },
        });
        const recipients = [
          initiator !== BookingActor.RENTER ? booking.renterId : null,
          initiator !== BookingActor.OWNER ? terms.ownerId : null,
        ].filter((id): id is string => !!id);
        await this.notifications.enqueue(
          recipients.map((userId) => ({
            userId,
            type: NotificationType.BOOKING_CANCELLED,
            dedupeKey: `booking-cancelled:${bookingId}:${userId}`,
            payload: {
              ...bookingSummary(booking, car),
              cancelledBy: initiator.toLowerCase(),
            },
          })),
          tx,
        );

        const payment = await tx.payment.findUnique({ where: { bookingId } });
        if (!payment) {
          return {
            booking,
            cancelled: true,
            refundIds: [],
            openIntentId: null,
          };
        }
        if (OPEN_PAYMENT_STATUSES.includes(payment.status)) {
          return {
            booking,
            cancelled: true,
            refundIds: [],
            openIntentId: payment.stripePaymentIntentId,
          };
        }
        if (payment.status !== PaymentStatus.HELD) {
          return {
            booking,
            cancelled: true,
            refundIds: [],
            openIntentId: null,
          };
        }

        const settlement = settleCancellation({
          initiator,
          policy: terms.cancellationPolicy,
          now,
          startAt,
          amountTotal: payment.amountTotal,
          ownerShareBps: this.getCancellationFeeOwnerShareBps(),
        });

        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status:
              settlement.refundAmount === payment.amountTotal
                ? PaymentStatus.REFUNDED
                : settlement.refundAmount === 0
                  ? PaymentStatus.TRANSFERRED
                  : PaymentStatus.PARTIALLY_REFUNDED,
          },
        });

        const refundIds: string[] = [];
        if (settlement.refundAmount > 0) {
          const refund = await tx.refund.create({
            data: {
              paymentId: payment.id,
              amount: settlement.refundAmount,
              reason: `booking_cancelled_by_${initiator.toLowerCase()}`,
            },
          });
          refundIds.push(refund.id);
        }

        if (settlement.forfeitedAmount > 0) {
          // The owner's share is owed from this moment on — whether or not
          // the transfer goes through right away. It is never turned into
          // platform revenue; the payout job retries it.
          await this.ledgerRepo.recordRelease(
            bookingId,
            settlement.ownerShare,
            settlement.platformShare,
            payment.currency,
            tx,
          );
          if (settlement.ownerShare > 0) {
            await tx.transferRecord.create({
              data: {
                bookingId,
                kind: TransferKind.CANCELLATION_FEE,
                amountOwner: settlement.ownerShare,
                amountPlatform: settlement.platformShare,
                status: TransferStatus.PENDING,
                nextAttemptAt: now,
              },
            });
          }
        }

        return { booking, cancelled: true, refundIds, openIntentId: null };
      },
    );

    if (!outcome.cancelled) {
      // Idempotent repeat of a cancel that already happened; anything else
      // means a concurrent confirm/handover won.
      if (outcome.booking.bookingStatus === BookingStatus.CANCELLED) {
        return outcome.booking;
      }
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_INVALID_STATE,
        message: `Cannot cancel booking that is already ${outcome.booking.bookingStatus}`,
      });
    }

    for (const refundId of outcome.refundIds) {
      await this.refundsProcessor.process(refundId);
    }
    if (outcome.openIntentId) {
      await this.cancelOpenIntent(bookingId, outcome.openIntentId);
    }
    await this.releaseDeposit(bookingId);

    return outcome.booking;
  }

  // Payment started but not captured when the booking was cancelled: stop
  // it at Stripe. If it can't be stopped (already processing / succeeded),
  // the captured money is refunded by refundLatePayment once it lands.
  private async cancelOpenIntent(bookingId: string, paymentIntentId: string) {
    try {
      await this.stripe.paymentIntents.cancel(
        paymentIntentId,
        {},
        {
          idempotencyKey: idempotencyKey(
            'bookings',
            `cancel-intent:${paymentIntentId}`,
            bookingId,
          ),
        },
      );
      await this.prisma.payment.updateMany({
        where: {
          stripePaymentIntentId: paymentIntentId,
          status: { in: [PaymentStatus.CREATED, PaymentStatus.FAILED] },
        },
        data: { status: PaymentStatus.CANCELED },
      });
    } catch (err) {
      this.logger.warn(
        `PaymentIntent ${paymentIntentId} of cancelled booking ${bookingId} could not be canceled (refunded automatically if it succeeds): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // A payment captured for a booking that was cancelled or expired in the
  // meantime: refund it in full, exactly once (the HELD -> REFUNDED
  // compare-and-set is the guard).
  async refundLatePayment(paymentId: string): Promise<void> {
    const refundId = await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        include: { booking: { select: { bookingStatus: true } } },
      });
      if (PAYABLE_BOOKING_STATUSES.includes(payment.booking.bookingStatus)) {
        return null;
      }
      const claimed = await tx.payment.updateMany({
        where: { id: paymentId, status: PaymentStatus.HELD },
        data: { status: PaymentStatus.REFUNDED },
      });
      if (claimed.count !== 1) return null;
      const refund = await tx.refund.create({
        data: {
          paymentId,
          amount: payment.amountTotal,
          reason: 'paid_after_cancellation',
        },
      });
      return refund.id;
    });
    if (refundId) {
      this.logger.warn(
        `Payment ${paymentId} arrived after its booking ended — refunding in full`,
      );
      await this.refundsProcessor.process(refundId);
    }
  }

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
}
