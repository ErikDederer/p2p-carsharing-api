import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  BookingActor,
  BookingStatus,
  NotificationType,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { DepositsService } from 'src/deposits/deposits.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { bookingSummary } from 'src/notifications/notification-templates';

// Payment states in which no money has moved and none can move once the
// PaymentIntent is canceled — only these bookings may be expired.
const UNPAID_PAYMENT_STATUSES: PaymentStatus[] = [
  PaymentStatus.CREATED,
  PaymentStatus.FAILED,
  PaymentStatus.CANCELED,
];

const BATCH_SIZE = 100;

type OverdueBooking = Prisma.BookingGetPayload<{
  include: { payment: true; deposit: true; car: true };
}>;

// Releases calendar dates held by bookings that will never happen:
//  - PENDING requests the owner didn't answer before the rental start
//  - CONFIRMED bookings the renter didn't pay by paymentDueAt
// Same scheduling approach as PayoutJobService (env read at runtime).
@Injectable()
export class BookingExpiryService implements OnModuleInit {
  private readonly logger = new Logger(BookingExpiryService.name);

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly depositsService: DepositsService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    const minutes = Number(
      this.config.get<string>('BOOKING_EXPIRY_JOB_INTERVAL_MINUTES', '5'),
    );
    const interval = setInterval(
      () => {
        this.run().catch((err) => {
          this.logger.error(
            `Booking expiry run crashed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      minutes * 60 * 1000,
    );
    this.schedulerRegistry.addInterval('booking-expiry', interval);
  }

  async run(now = new Date()): Promise<void> {
    // Requests the owner never answered before the start
    const unanswered = await this.prisma.booking.findMany({
      where: { bookingStatus: BookingStatus.PENDING, startAt: { lte: now } },
      include: { car: true },
      take: BATCH_SIZE,
    });
    for (const booking of unanswered) {
      await this.prisma
        .$transaction(async (tx) => {
          const claimed = await tx.booking.updateMany({
            where: { id: booking.id, bookingStatus: BookingStatus.PENDING },
            data: {
              bookingStatus: BookingStatus.EXPIRED,
              cancelledAt: now,
              cancelledBy: BookingActor.SYSTEM,
              cancellationReason: 'request_not_answered',
            },
          });
          if (claimed.count !== 1) return;
          await this.notifications.enqueue(
            {
              userId: booking.renterId,
              type: NotificationType.BOOKING_EXPIRED,
              dedupeKey: `booking-expired:${booking.id}`,
              payload: {
                ...bookingSummary(booking, booking.car),
                reason: 'the owner did not answer in time',
              },
            },
            tx,
          );
        })
        .catch((err) =>
          this.logger.error(
            `Could not expire request ${booking.id}: ${String(err)}`,
          ),
        );
    }

    // Only bookings whose payment provably hasn't gone through are picked
    // up — a PROCESSING / HELD payment is never selected, so stuck rows
    // can't fill the batch and starve the rest.
    const overdue = await this.prisma.booking.findMany({
      where: {
        bookingStatus: BookingStatus.CONFIRMED,
        paymentDueAt: { lte: now },
        OR: [
          { payment: { is: null } },
          { payment: { status: { in: UNPAID_PAYMENT_STATUSES } } },
        ],
      },
      include: { payment: true, deposit: true, car: true },
      orderBy: { paymentDueAt: 'asc' },
      take: BATCH_SIZE,
    });

    for (const booking of overdue) {
      await this.expireUnpaid(booking, now).catch((err) => {
        this.logger.error(
          `Could not expire unpaid booking ${booking.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  private async expireUnpaid(
    booking: OverdueBooking,
    now: Date,
  ): Promise<void> {
    // Cancel on Stripe first: once the PaymentIntent is canceled the renter
    // can no longer pay, so releasing the dates afterwards is safe. If it
    // can't be canceled (the renter is paying right now) we keep the dates.
    if (
      booking.payment &&
      !(await this.cancelIntent(
        booking.payment.stripePaymentIntentId,
        `payment-expire:${booking.id}`,
      ))
    ) {
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.booking.updateMany({
        where: { id: booking.id, bookingStatus: BookingStatus.CONFIRMED },
        data: {
          bookingStatus: BookingStatus.EXPIRED,
          cancelledAt: now,
          cancelledBy: BookingActor.SYSTEM,
          cancellationReason: 'payment_timeout',
        },
      });
      if (claimed.count === 0) return;

      if (booking.payment) {
        await tx.payment.updateMany({
          where: {
            id: booking.payment.id,
            status: { in: [PaymentStatus.CREATED, PaymentStatus.FAILED] },
          },
          data: { status: PaymentStatus.CANCELED },
        });
      }
      // Any deposit (pending card or hold) is returned by the release job;
      // it doesn't hold the dates, so it never blocks the expiry itself.
      await this.depositsService.scheduleRelease(booking.id, now, tx);
      await this.notifications.enqueue(
        {
          userId: booking.renterId,
          type: NotificationType.BOOKING_EXPIRED,
          dedupeKey: `booking-expired:${booking.id}`,
          payload: {
            ...bookingSummary(booking, booking.car),
            reason: 'payment was not completed in time',
          },
        },
        tx,
      );
    });

    this.logger.log(`Booking ${booking.id} expired: not paid in time`);
  }

  // true when the PaymentIntent is (now) canceled, false when it can't be
  // because money is already moving (processing / succeeded).
  private async cancelIntent(
    paymentIntentId: string,
    operation: string,
  ): Promise<boolean> {
    try {
      await this.stripe.paymentIntents.cancel(
        paymentIntentId,
        {},
        {
          idempotencyKey: idempotencyKey(
            'bookings',
            operation,
            paymentIntentId,
          ),
        },
      );
      return true;
    } catch (err) {
      const intent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
      if (intent.status === 'canceled') return true;
      this.logger.warn(
        `PaymentIntent ${paymentIntentId} not canceled (status ${intent.status}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
}
