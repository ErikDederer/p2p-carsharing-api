import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingActor,
  BookingStatus,
  CarStatus,
  NotificationType,
  DepositStatus,
  PaymentStatus,
  PeriodType,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { CreateBookingDto } from './dto/create-bookings.dto';
import { CancellationService } from 'src/refunds/cancellation.service';
import { DepositsService } from 'src/deposits/deposits.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { bookingSummary } from 'src/notifications/notification-templates';
import { ERROR_CODES } from 'src/common/errors/error-codes';
import {
  isExclusionViolation,
  isTransientDbError,
} from 'src/common/prisma/prisma-errors';
import { calculateBookingTerms, centsToDecimal } from './booking-terms';

// States in which a booking occupies the car's calendar. Must match the
// WHERE clause of the bookings_no_overlap exclusion constraint.
export const DATE_HOLDING_STATUSES: BookingStatus[] = [
  BookingStatus.CONFIRMED,
  BookingStatus.IN_PROGRESS,
];

const OVERLAP_CONSTRAINT = 'bookings_no_overlap';

// States from which the renter or the owner may still cancel. Once the car
// has been handed over, a cancellation is an admin/dispute matter.
const CANCELLABLE_STATUSES: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
];

const HOUR_MS = 60 * 60 * 1000;

function invalidState(message: string) {
  return new BadRequestException({
    code: ERROR_CODES.BOOKING_INVALID_STATE,
    message,
  });
}

function datesUnavailable(message: string) {
  return new BadRequestException({
    code: ERROR_CODES.BOOKING_DATES_UNAVAILABLE,
    message,
  });
}

@Injectable()
export class BookingsService {
  constructor(
    private prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly cancellationService: CancellationService,
    private readonly depositsService: DepositsService,
    private readonly notifications: NotificationsService,
  ) {}

  private getPaymentDueHours(): number {
    return Number(this.config.get<string>('BOOKING_PAYMENT_DUE_HOURS', '24'));
  }

  private getHandoverEarlyMinutes(): number {
    return Number(this.config.get<string>('HANDOVER_EARLY_MINUTES', '0'));
  }

  private getPayoutHoldHours(): number {
    return Number(this.config.get<string>('PAYOUT_HOLD_HOURS', '48'));
  }

  private async findOwnedBooking(bookingId: string, ownerId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { car: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.car.ownerId !== ownerId) {
      throw new ForbiddenException('You are not the owner of this car');
    }
    return booking;
  }

  private async assertOwnerCanReceivePayouts(ownerId: string) {
    // Payouts can only ever reach the owner once their Stripe Express
    // account has an active `transfers` capability — block the booking
    // itself rather than accepting money we won't be able to pay out later.
    const ownerStripeAccount = await this.prisma.stripeAccount.findUnique({
      where: { userId: ownerId },
    });
    if (!ownerStripeAccount?.transfersActive) {
      throw new BadRequestException({
        code: ERROR_CODES.CONNECT_ONBOARDING_INCOMPLETE,
        message:
          'This car cannot be booked yet: the owner has not completed payout onboarding.',
      });
    }
  }

  private async assertNoBlockedSlot(carId: string, startAt: Date, endAt: Date) {
    const blockedSlot = await this.prisma.slot.findFirst({
      where: {
        carId,
        periodType: PeriodType.blocked,
        dateFrom: { lt: endAt },
        dateTo: { gt: startAt },
      },
    });
    if (blockedSlot) {
      throw datesUnavailable(
        'The car is blocked for maintenance or other reasons during these dates.',
      );
    }
  }

  // 1. Create a new booking request
  // Changed arguments order to match controller call: (userId, createBookingDto)
  async createBooking(renterId: string, dto: CreateBookingDto) {
    const { carId, startAt, endAt } = dto;
    const bookingStart = new Date(startAt);
    const bookingEnd = new Date(endAt);

    if (bookingStart >= bookingEnd) {
      throw new BadRequestException('End date must be after start date');
    }
    if (bookingStart.getTime() <= Date.now()) {
      throw new BadRequestException('Start date must be in the future');
    }

    const renter = await this.prisma.user.findUnique({
      where: { id: renterId },
      select: { phone: true },
    });
    if (!renter?.phone) {
      throw new BadRequestException(
        'You must add a phone number before booking a car',
      );
    }

    // Find the target vehicle — a deleted listing is treated as missing
    const car = await this.prisma.car.findFirst({
      where: { id: carId, deletedAt: null },
      include: { owner: { select: { isBlocked: true, deletedAt: true } } },
    });

    if (!car) {
      throw new NotFoundException('Car not found');
    }

    // Prevent owners from booking their own cars
    if (car.ownerId === renterId) {
      throw new BadRequestException('You cannot book your own car');
    }

    if (
      car.carStatus === CarStatus.inactive ||
      car.owner.isBlocked ||
      car.owner.deletedAt
    ) {
      throw new BadRequestException({
        code: ERROR_CODES.CAR_UNAVAILABLE,
        message: 'This car is currently not available for booking.',
      });
    }

    await this.assertOwnerCanReceivePayouts(car.ownerId);

    // Check if the requested interval fully fits into an available time slot
    const availableSlot = await this.prisma.slot.findFirst({
      where: {
        carId,
        periodType: PeriodType.available,
        dateFrom: { lte: bookingStart },
        dateTo: { gte: bookingEnd },
      },
    });

    if (!availableSlot) {
      throw datesUnavailable(
        "The selected dates are outside of the car's availability window.",
      );
    }

    await this.assertNoBlockedSlot(carId, bookingStart, bookingEnd);

    // Early, friendly check only — the authoritative guard is the
    // bookings_no_overlap constraint enforced at confirmation time.
    const overlappingBooking = await this.prisma.booking.findFirst({
      where: {
        carId,
        bookingStatus: { in: DATE_HOLDING_STATUSES },
        startAt: { lt: bookingEnd },
        endAt: { gt: bookingStart },
      },
    });

    if (overlappingBooking) {
      throw datesUnavailable('The car is already booked for these dates.');
    }

    // A double-clicked "Book" must not create two requests.
    const duplicateRequest = await this.prisma.booking.findFirst({
      where: {
        carId,
        renterId,
        bookingStatus: BookingStatus.PENDING,
        startAt: { lt: bookingEnd },
        endAt: { gt: bookingStart },
      },
    });
    if (duplicateRequest) {
      throw invalidState(
        'You already have a pending request for this car on these dates.',
      );
    }

    // Snapshot of the agreed terms — later edits of the listing (price,
    // deposit, cancellation policy) never change this booking.
    const terms = calculateBookingTerms(car, bookingStart, bookingEnd);

    const booking = await this.prisma.booking.create({
      data: {
        carId,
        renterId,
        startAt: bookingStart,
        endAt: bookingEnd,
        currency: 'eur',
        pricePerDayCents: terms.pricePerDayCents,
        totalPriceCents: terms.totalPriceCents,
        depositAmountCents: terms.depositAmountCents,
        totalPrice: centsToDecimal(terms.totalPriceCents),
        depositAmount: centsToDecimal(terms.depositAmountCents),
        cancellationPolicy: car.cancellationPolicy,
        bookingStatus: BookingStatus.PENDING,
      },
    });
    await this.notifications.enqueue({
      userId: car.ownerId,
      type: NotificationType.BOOKING_REQUESTED,
      dedupeKey: `booking-requested:${booking.id}`,
      payload: bookingSummary(booking, car),
    });
    return booking;
  }

  // 2. Get bookings made by the current user (Renter mode)
  async getMyBookings(renterId: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { renterId },
      include: {
        // Status only — lets the list show "pay now" / "paid" without a
        // request per booking.
        payment: {
          select: { status: true, amountTotal: true, currency: true },
        },
        deposit: { select: { status: true, amount: true } },
        car: {
          include: {
            photos: true,
            owner: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return bookings.map((booking) => ({
      ...booking,
      car: {
        ...booking.car,
        // Owner contact details only once the booking actually holds the car
        owner: DATE_HOLDING_STATUSES.includes(booking.bookingStatus)
          ? booking.car.owner
          : null,
      },
    }));
  }

  // 2b. Get a single booking — used by the checkout/payment-status screen.
  // Visible to the renter who made it and the owner of the car; anyone
  // else gets a 403 rather than a 404 to avoid leaking whether the id exists.
  async getBookingById(bookingId: string, userId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        car: {
          include: {
            photos: true,
            owner: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            },
          },
        },
        renter: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        payment: true,
        deposit: true,
      },
    });

    if (!booking) throw new NotFoundException('Booking not found');

    if (booking.renterId !== userId && booking.car.ownerId !== userId) {
      throw new ForbiddenException('This is not your booking');
    }

    return booking;
  }

  // 3. Get booking requests received for the user's fleet
  async getBookingStats(userId: string) {
    const [
      myPending,
      myConfirmed,
      myCancelled,
      incomingPending,
      incomingConfirmed,
      incomingCancelled,
    ] = await Promise.all([
      this.prisma.booking.count({
        where: { renterId: userId, bookingStatus: BookingStatus.PENDING },
      }),
      this.prisma.booking.count({
        where: { renterId: userId, bookingStatus: BookingStatus.CONFIRMED },
      }),
      this.prisma.booking.count({
        where: { renterId: userId, bookingStatus: BookingStatus.CANCELLED },
      }),
      this.prisma.booking.count({
        where: {
          car: { ownerId: userId },
          bookingStatus: BookingStatus.PENDING,
        },
      }),
      this.prisma.booking.count({
        where: {
          car: { ownerId: userId },
          bookingStatus: BookingStatus.CONFIRMED,
        },
      }),
      this.prisma.booking.count({
        where: {
          car: { ownerId: userId },
          bookingStatus: BookingStatus.CANCELLED,
        },
      }),
    ]);

    return {
      myBookings: {
        pending: myPending,
        confirmed: myConfirmed,
        cancelled: myCancelled,
      },
      incoming: {
        pending: incomingPending,
        confirmed: incomingConfirmed,
        cancelled: incomingCancelled,
      },
    };
  }

  // 3. Get booking requests received for the user's fleet (Owner mode)
  async getIncomingBookings(ownerId: string) {
    return this.prisma.booking.findMany({
      where: {
        car: { ownerId },
      },
      include: {
        payment: {
          select: { status: true, amountTotal: true, currency: true },
        },
        deposit: { select: { status: true, amount: true } },
        car: {
          include: {
            photos: { orderBy: { sortOrder: 'asc' }, take: 1 },
          },
        },
        renter: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // 4. Confirm a pending booking request (Car owner action).
  // Repeating the call on an already confirmed booking returns it unchanged.
  async confirmBooking(bookingId: string, ownerId: string) {
    const booking = await this.findOwnedBooking(bookingId, ownerId);

    if (booking.bookingStatus === BookingStatus.CONFIRMED) return booking;
    if (booking.bookingStatus !== BookingStatus.PENDING) {
      throw invalidState(
        `Cannot confirm booking with status ${booking.bookingStatus}`,
      );
    }

    const now = new Date();
    if (booking.startAt <= now) {
      throw invalidState('The requested start time has already passed');
    }

    // Re-check everything that may have changed since the request was made
    if (booking.car.deletedAt || booking.car.carStatus === CarStatus.inactive) {
      throw new BadRequestException({
        code: ERROR_CODES.CAR_UNAVAILABLE,
        message: 'This car is no longer available for booking.',
      });
    }
    await this.assertOwnerCanReceivePayouts(ownerId);
    await this.assertNoBlockedSlot(
      booking.carId,
      booking.startAt,
      booking.endAt,
    );

    // The renter gets BOOKING_PAYMENT_DUE_HOURS to pay, but never past the
    // start of the rental. Unpaid bookings are expired by
    // BookingExpiryService, which frees the dates again.
    const paymentDueAt = new Date(
      Math.min(
        now.getTime() + this.getPaymentDueHours() * HOUR_MS,
        booking.startAt.getTime(),
      ),
    );

    let claimed: { count: number } | undefined;
    for (let attempt = 1; !claimed; attempt++) {
      try {
        // Conditional update = atomic PENDING -> CONFIRMED transition; the
        // exclusion constraint rejects it if another confirmed booking
        // overlaps, even when both confirmations run at the same instant.
        claimed = await this.prisma.booking.updateMany({
          where: { id: bookingId, bookingStatus: BookingStatus.PENDING },
          data: {
            bookingStatus: BookingStatus.CONFIRMED,
            confirmedAt: now,
            paymentDueAt,
          },
        });
      } catch (err) {
        if (isExclusionViolation(err, OVERLAP_CONSTRAINT)) {
          throw datesUnavailable(
            'Cannot confirm. Another booking was already approved for these dates.',
          );
        }
        // A concurrent confirmation can make PostgreSQL abort with a
        // deadlock instead of the constraint error — retrying resolves it
        // into the proper outcome (success or BOOKING_DATES_UNAVAILABLE).
        if (isTransientDbError(err) && attempt < 3) continue;
        throw err;
      }
    }

    const current = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    if (
      claimed.count === 0 &&
      current.bookingStatus !== BookingStatus.CONFIRMED
    ) {
      throw invalidState(
        `Cannot confirm booking with status ${current.bookingStatus}`,
      );
    }
    await this.notifications.enqueue({
      userId: current.renterId,
      type: NotificationType.BOOKING_CONFIRMED,
      dedupeKey: `booking-confirmed:${current.id}`,
      payload: {
        ...bookingSummary(current, booking.car),
        amountCents: current.totalPriceCents,
        paymentDueAt: current.paymentDueAt?.toISOString() ?? null,
      },
    });
    return current;
  }

  // 5. Cancel a booking (Allowed for both the renter and the car owner)
  async cancelBooking(bookingId: string, userId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { car: true },
    });

    if (!booking) throw new NotFoundException('Booking not found');

    const isRenter = booking.renterId === userId;
    const isOwner = booking.car.ownerId === userId;

    if (!isRenter && !isOwner) {
      throw new ForbiddenException('You cannot cancel this booking');
    }

    if (!CANCELLABLE_STATUSES.includes(booking.bookingStatus)) {
      throw invalidState(
        `Cannot cancel booking that is already ${booking.bookingStatus}`,
      );
    }

    // The policy comes from the booking snapshot, not the current listing.
    return this.cancellationService.cancelWithRefund(
      bookingId,
      {
        ownerId: booking.car.ownerId,
        cancellationPolicy: booking.cancellationPolicy,
      },
      booking.startAt,
      isOwner ? BookingActor.OWNER : BookingActor.RENTER,
    );
  }

  // 6. Hand the car over (Owner action). Requires the rental to be paid and
  // — when the booking has one — the deposit to be secured.
  async pickUpBooking(bookingId: string, ownerId: string) {
    const booking = await this.findOwnedBooking(bookingId, ownerId);

    if (booking.bookingStatus === BookingStatus.IN_PROGRESS) return booking;
    if (booking.bookingStatus !== BookingStatus.CONFIRMED) {
      throw invalidState(
        `Cannot hand over a booking with status ${booking.bookingStatus}`,
      );
    }

    const now = new Date();
    const earliest =
      booking.startAt.getTime() - this.getHandoverEarlyMinutes() * 60 * 1000;
    if (now.getTime() < earliest) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_NOT_STARTED,
        message: 'The rental has not started yet',
      });
    }

    const [payment, deposit] = await Promise.all([
      this.prisma.payment.findUnique({ where: { bookingId } }),
      this.prisma.deposit.findUnique({ where: { bookingId } }),
    ]);
    if (payment?.status !== PaymentStatus.HELD) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_NOT_PAID,
        message: 'This booking must be paid before the car is handed over',
      });
    }
    if (
      booking.depositAmountCents > 0 &&
      deposit?.status !== DepositStatus.AUTHORIZED &&
      deposit?.status !== DepositStatus.CHARGED
    ) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_DEPOSIT_MISSING,
        message: 'The deposit must be secured before the car is handed over',
      });
    }

    const claimed = await this.prisma.booking.updateMany({
      where: { id: bookingId, bookingStatus: BookingStatus.CONFIRMED },
      data: { bookingStatus: BookingStatus.IN_PROGRESS, pickedUpAt: now },
    });
    const current = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    if (
      claimed.count === 0 &&
      current.bookingStatus !== BookingStatus.IN_PROGRESS
    ) {
      throw invalidState(
        `Cannot hand over a booking with status ${current.bookingStatus}`,
      );
    }
    return current;
  }

  // 7. Car returned — completes the rental (Owner action). Starts the
  // payout hold/dispute window. Also accepted straight from CONFIRMED
  // (frontends that don't record the handover yet), but never before the
  // rental has started, so a future booking can't trigger an early payout.
  async completeBooking(bookingId: string, ownerId: string) {
    const booking = await this.findOwnedBooking(bookingId, ownerId);

    if (booking.bookingStatus === BookingStatus.COMPLETED) return booking;
    if (
      booking.bookingStatus !== BookingStatus.IN_PROGRESS &&
      booking.bookingStatus !== BookingStatus.CONFIRMED
    ) {
      throw invalidState(
        'Only confirmed or in-progress bookings can be marked as completed',
      );
    }

    const now = new Date();
    if (booking.startAt > now) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_NOT_STARTED,
        message: 'A booking cannot be completed before it has started',
      });
    }

    // The payout hold/dispute window only makes sense once the renter has
    // actually paid — a booking can't be "completed" for payout purposes
    // while its Payment is still unpaid/failed.
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });
    if (!payment || payment.status !== PaymentStatus.HELD) {
      throw new BadRequestException({
        code: ERROR_CODES.BOOKING_NOT_PAID,
        message: 'This booking must be paid before it can be completed',
      });
    }

    const disputeWindowEndsAt = new Date(
      now.getTime() + this.getPayoutHoldHours() * HOUR_MS,
    );

    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.booking.updateMany({
        where: {
          id: bookingId,
          bookingStatus: {
            in: [BookingStatus.IN_PROGRESS, BookingStatus.CONFIRMED],
          },
        },
        data: { bookingStatus: BookingStatus.COMPLETED, returnedAt: now },
      });
      if (claimed.count === 0) {
        // Lost a race with a concurrent complete/cancel — report the state
        // that won instead of starting a second dispute window.
        const current = await tx.booking.findUniqueOrThrow({
          where: { id: bookingId },
        });
        if (current.bookingStatus === BookingStatus.COMPLETED) return current;
        throw invalidState(
          `Cannot complete booking with status ${current.bookingStatus}`,
        );
      }
      await tx.payment.update({
        where: { id: payment.id },
        data: { disputeWindowEndsAt },
      });
      // The deposit goes back at the same moment the owner payout becomes
      // due — but on its own schedule (DepositReleaseService), so a failed
      // payout can't keep the renter's deposit.
      await this.depositsService.scheduleRelease(
        bookingId,
        disputeWindowEndsAt,
        tx,
      );
      return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
    });
  }
}
