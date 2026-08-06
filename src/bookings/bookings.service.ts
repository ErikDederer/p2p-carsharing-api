import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus, PaymentStatus, PeriodType } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { CreateBookingDto } from './dto/create-bookings.dto';
import { CancellationService } from 'src/refunds/cancellation.service';
import { ERROR_CODES } from 'src/common/errors/error-codes';

@Injectable()
export class BookingsService {
  constructor(
    private prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly cancellationService: CancellationService,
  ) {}

  // 1. Create a new booking request
  // Changed arguments order to match controller call: (userId, createBookingDto)
  async createBooking(renterId: string, dto: CreateBookingDto) {
    const { carId, startAt, endAt } = dto;
    const bookingStart = new Date(startAt);
    const bookingEnd = new Date(endAt);

    if (bookingStart >= bookingEnd) {
      throw new BadRequestException('End date must be after start date');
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

    // Find the target vehicle
    const car = await this.prisma.car.findUnique({
      where: { id: carId },
    });

    if (!car) {
      throw new NotFoundException('Car not found');
    }

    // Prevent owners from booking their own cars
    if (car.ownerId === renterId) {
      throw new BadRequestException('You cannot book your own car');
    }

    // Payouts can only ever reach the owner once their Stripe Express
    // account has an active `transfers` capability — block the booking
    // itself rather than accepting money we won't be able to pay out later.
    const ownerStripeAccount = await this.prisma.stripeAccount.findUnique({
      where: { userId: car.ownerId },
    });
    if (!ownerStripeAccount?.transfersActive) {
      throw new BadRequestException({
        code: ERROR_CODES.CONNECT_ONBOARDING_INCOMPLETE,
        message:
          'This car cannot be booked yet: the owner has not completed payout onboarding.',
      });
    }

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
      throw new BadRequestException(
        "The selected dates are outside of the car's availability window.",
      );
    }

    // Check if the requested interval overlaps with any blocked (maintenance) slots
    const blockedSlot = await this.prisma.slot.findFirst({
      where: {
        carId,
        periodType: PeriodType.blocked,
        dateFrom: { lt: bookingEnd },
        dateTo: { gt: bookingStart },
      },
    });

    if (blockedSlot) {
      throw new BadRequestException(
        'The car is blocked for maintenance or other reasons during these dates.',
      );
    }

    // Check for calendar conflicts with other already CONFIRMED bookings
    const overlappingBooking = await this.prisma.booking.findFirst({
      where: {
        carId,
        bookingStatus: BookingStatus.CONFIRMED,
        startAt: { lt: bookingEnd },
        endAt: { gt: bookingStart },
      },
    });

    if (overlappingBooking) {
      throw new BadRequestException(
        'The car is already booked for these dates.',
      );
    }

    // Calculate total price based on rental days count
    const diffTime = Math.abs(bookingEnd.getTime() - bookingStart.getTime());
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    const pricePerDay = Number(car.pricePerDay);
    const totalPrice = pricePerDay * diffDays;
    const depositAmount = car.deposit;

    // Save the new booking with default PENDING status
    return this.prisma.booking.create({
      data: {
        carId,
        renterId,
        startAt: bookingStart,
        endAt: bookingEnd,
        totalPrice,
        depositAmount,
        bookingStatus: BookingStatus.PENDING,
      },
    });
  }

  // 2. Get bookings made by the current user (Renter mode)
  async getMyBookings(renterId: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { renterId },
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
      },
      orderBy: { createdAt: 'desc' },
    });

    return bookings.map((booking) => ({
      ...booking,
      car: {
        ...booking.car,
        owner:
          booking.bookingStatus === BookingStatus.CONFIRMED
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

  // 4. Confirm a pending booking request (Car owner action)
  async confirmBooking(bookingId: string, ownerId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { car: true },
    });

    if (!booking) throw new NotFoundException('Booking not found');

    if (booking.car.ownerId !== ownerId) {
      throw new ForbiddenException('You are not the owner of this car');
    }

    if (booking.bookingStatus !== BookingStatus.PENDING) {
      throw new BadRequestException(
        `Cannot confirm booking with status ${booking.bookingStatus}`,
      );
    }

    // Re-verify overlaps right before confirmation to prevent race conditions
    const overlapping = await this.prisma.booking.findFirst({
      where: {
        carId: booking.carId,
        bookingStatus: BookingStatus.CONFIRMED,
        id: { not: bookingId },
        startAt: { lt: booking.endAt },
        endAt: { gt: booking.startAt },
      },
    });

    if (overlapping) {
      throw new BadRequestException(
        'Cannot confirm. Another booking was already approved for these dates.',
      );
    }

    return this.prisma.booking.update({
      where: { id: bookingId },
      data: { bookingStatus: BookingStatus.CONFIRMED },
    });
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

    if (
      booking.bookingStatus === BookingStatus.COMPLETED ||
      booking.bookingStatus === BookingStatus.CANCELLED
    ) {
      throw new BadRequestException(
        `Cannot cancel booking that is already ${booking.bookingStatus}`,
      );
    }

    return this.cancellationService.cancelWithRefund(
      bookingId,
      booking.car,
      booking.startAt,
    );
  }

  // 6. Complete a rental flow (Owner marks it completed after vehicle return)
  async completeBooking(bookingId: string, ownerId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { car: true },
    });

    if (!booking) throw new NotFoundException('Booking not found');

    if (booking.car.ownerId !== ownerId) {
      throw new ForbiddenException('You are not the owner of this car');
    }

    if (booking.bookingStatus !== BookingStatus.CONFIRMED) {
      throw new BadRequestException(
        'Only confirmed bookings can be marked as completed',
      );
    }

    // The payout hold/dispute window only makes sense once the renter has
    // actually paid — a booking can't be "completed" for payout purposes
    // while its Payment is still unpaid/failed.
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });
    if (!payment || payment.status !== PaymentStatus.HELD) {
      throw new BadRequestException(
        'This booking must be paid before it can be completed',
      );
    }

    const payoutHoldHours = Number(
      this.config.get<string>('PAYOUT_HOLD_HOURS', '48'),
    );
    const disputeWindowEndsAt = new Date(
      Date.now() + payoutHoldHours * 60 * 60 * 1000,
    );

    const [updatedBooking] = await this.prisma.$transaction([
      this.prisma.booking.update({
        where: { id: bookingId },
        data: { bookingStatus: BookingStatus.COMPLETED },
      }),
      this.prisma.payment.update({
        where: { id: payment.id },
        data: { disputeWindowEndsAt },
      }),
    ]);

    return updatedBooking;
  }
}
