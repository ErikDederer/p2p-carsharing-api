import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingActor,
  BookingStatus,
  CancellationPolicy,
  CarStatus,
  DepositStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { CancellationService } from 'src/refunds/cancellation.service';
import { DepositsService } from 'src/deposits/deposits.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { BookingsService } from './bookings.service';

const NOW = new Date('2026-08-01T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

type Mocked = Record<string, Record<string, jest.Mock>> & {
  $transaction: jest.Mock;
};

function makePrisma(): Mocked {
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue({ phone: '+491234' }) },
    car: { findFirst: jest.fn() },
    stripeAccount: {
      findUnique: jest.fn().mockResolvedValue({ transfersActive: true }),
    },
    slot: { findFirst: jest.fn() },
    booking: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    payment: { findUnique: jest.fn(), update: jest.fn() },
    deposit: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  } as unknown as Mocked;
  prisma.$transaction.mockImplementation((fn: (tx: Mocked) => unknown) =>
    fn(prisma),
  );
  return prisma;
}

const expectCode = async (promise: Promise<unknown>, code: string) => {
  await expect(promise).rejects.toBeInstanceOf(BadRequestException);
  await promise.catch((err: BadRequestException) =>
    expect(err.getResponse()).toMatchObject({ code }),
  );
};

describe('BookingsService', () => {
  let service: BookingsService;
  let prisma: Mocked;
  let config: { get: jest.Mock };
  let cancellationService: { cancelWithRefund: jest.Mock };
  let depositsService: { scheduleRelease: jest.Mock };
  let notifications: { enqueue: jest.Mock };

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(NOW);
    prisma = makePrisma();
    config = { get: jest.fn((_key: string, fallback: unknown) => fallback) };
    cancellationService = { cancelWithRefund: jest.fn() };
    depositsService = { scheduleRelease: jest.fn() };
    notifications = { enqueue: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: CancellationService, useValue: cancellationService },
        { provide: DepositsService, useValue: depositsService },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    service = module.get(BookingsService);
  });

  afterEach(() => jest.useRealTimers());

  describe('createBooking', () => {
    const car = {
      id: 'car1',
      ownerId: 'owner1',
      pricePerDay: new Prisma.Decimal('49.90'),
      deposit: new Prisma.Decimal('300'),
      carStatus: CarStatus.active,
      cancellationPolicy: CancellationPolicy.STRICT,
      owner: { isBlocked: false, deletedAt: null },
    };
    const dto = {
      carId: 'car1',
      startAt: '2026-09-01T10:00:00.000Z',
      endAt: '2026-09-03T10:00:00.000Z',
    };

    beforeEach(() => {
      prisma.car.findFirst.mockResolvedValue(car);
      prisma.slot.findFirst
        .mockResolvedValueOnce({ id: 'available-slot' }) // availability window
        .mockResolvedValueOnce(null); // no blocked slot
      prisma.booking.create.mockImplementation(({ data }) => data);
    });

    it('snapshots price, deposit, currency and policy in integer cents', async () => {
      const booking = await service.createBooking('renter1', dto);

      expect(booking).toMatchObject({
        bookingStatus: BookingStatus.PENDING,
        currency: 'eur',
        pricePerDayCents: 4990,
        totalPriceCents: 9980,
        depositAmountCents: 30000,
        cancellationPolicy: CancellationPolicy.STRICT,
      });
      expect(String(booking.totalPrice)).toBe('99.8');
    });

    it('rejects a start in the past', async () => {
      await expect(
        service.createBooking('renter1', {
          ...dto,
          startAt: '2026-07-01T10:00:00.000Z',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.booking.create).not.toHaveBeenCalled();
    });

    it('treats a deleted listing as not found', async () => {
      prisma.car.findFirst.mockResolvedValue(null);

      await expect(service.createBooking('renter1', dto)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.car.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'car1', deletedAt: null },
        }),
      );
    });

    it.each([
      ['an inactive listing', { carStatus: CarStatus.inactive }],
      ['a blocked owner', { owner: { isBlocked: true, deletedAt: null } }],
      [
        'a deleted owner',
        { owner: { isBlocked: false, deletedAt: new Date() } },
      ],
    ])('rejects %s with CAR_UNAVAILABLE', async (_label, patch) => {
      prisma.car.findFirst.mockResolvedValue({ ...car, ...patch });

      await expectCode(
        service.createBooking('renter1', dto),
        'CAR_UNAVAILABLE',
      );
    });

    it('blocks the booking when the owner has no Stripe account at all', async () => {
      prisma.stripeAccount.findUnique.mockResolvedValue(null);

      await expectCode(
        service.createBooking('renter1', dto),
        'CONNECT_ONBOARDING_INCOMPLETE',
      );
      expect(prisma.booking.create).not.toHaveBeenCalled();
    });

    it('blocks the booking when transfers capability is not active', async () => {
      prisma.stripeAccount.findUnique.mockResolvedValue({
        transfersActive: false,
      });

      await expectCode(
        service.createBooking('renter1', dto),
        'CONNECT_ONBOARDING_INCOMPLETE',
      );
    });

    it('rejects dates already held by a confirmed booking', async () => {
      prisma.booking.findFirst.mockResolvedValueOnce({ id: 'other' });

      await expectCode(
        service.createBooking('renter1', dto),
        'BOOKING_DATES_UNAVAILABLE',
      );
    });

    it('rejects a duplicate pending request from the same renter', async () => {
      prisma.booking.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'my-earlier-request' });

      await expectCode(
        service.createBooking('renter1', dto),
        'BOOKING_INVALID_STATE',
      );
      expect(prisma.booking.create).not.toHaveBeenCalled();
    });

    it('rejects booking your own car', async () => {
      await expect(service.createBooking('owner1', dto)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('confirmBooking', () => {
    const pending = {
      id: 'b1',
      carId: 'car1',
      renterId: 'renter1',
      startAt: new Date(NOW.getTime() + 72 * HOUR),
      endAt: new Date(NOW.getTime() + 96 * HOUR),
      bookingStatus: BookingStatus.PENDING,
      car: {
        ownerId: 'owner1',
        deletedAt: null,
        carStatus: CarStatus.active,
      },
    };

    beforeEach(() => {
      prisma.booking.findUnique.mockResolvedValue(pending);
      prisma.slot.findFirst.mockResolvedValue(null);
      prisma.booking.findUniqueOrThrow.mockResolvedValue({
        ...pending,
        bookingStatus: BookingStatus.CONFIRMED,
      });
    });

    it('atomically moves PENDING -> CONFIRMED with a payment deadline', async () => {
      await service.confirmBooking('b1', 'owner1');

      expect(prisma.booking.updateMany).toHaveBeenCalledWith({
        where: { id: 'b1', bookingStatus: BookingStatus.PENDING },
        data: {
          bookingStatus: BookingStatus.CONFIRMED,
          confirmedAt: NOW,
          paymentDueAt: new Date(NOW.getTime() + 24 * HOUR),
        },
      });
    });

    it('never sets the payment deadline after the rental start', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...pending,
        startAt: new Date(NOW.getTime() + 2 * HOUR),
      });

      await service.confirmBooking('b1', 'owner1');

      const { data } = prisma.booking.updateMany.mock.calls[0][0] as {
        data: { paymentDueAt: Date };
      };
      expect(data.paymentDueAt).toEqual(new Date(NOW.getTime() + 2 * HOUR));
    });

    it('maps the exclusion-constraint violation to BOOKING_DATES_UNAVAILABLE', async () => {
      prisma.booking.updateMany.mockRejectedValue(
        Object.assign(
          new Error(
            'conflicting key value violates exclusion constraint "bookings_no_overlap"',
          ),
          {
            code: '23P01',
          },
        ),
      );

      await expectCode(
        service.confirmBooking('b1', 'owner1'),
        'BOOKING_DATES_UNAVAILABLE',
      );
    });

    it('retries a transient deadlock and then reports the real outcome', async () => {
      prisma.booking.updateMany
        .mockRejectedValueOnce(
          Object.assign(new Error('deadlock detected'), { code: '40P01' }),
        )
        .mockResolvedValueOnce({ count: 1 });

      await expect(
        service.confirmBooking('b1', 'owner1'),
      ).resolves.toMatchObject({ bookingStatus: BookingStatus.CONFIRMED });
      expect(prisma.booking.updateMany).toHaveBeenCalledTimes(2);
    });

    it('gives up after three transient failures', async () => {
      prisma.booking.updateMany.mockRejectedValue(
        Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      );

      await expect(service.confirmBooking('b1', 'owner1')).rejects.toThrow(
        'deadlock',
      );
      expect(prisma.booking.updateMany).toHaveBeenCalledTimes(3);
    });

    it('rethrows unrelated database errors', async () => {
      prisma.booking.updateMany.mockRejectedValue(new Error('db down'));

      await expect(service.confirmBooking('b1', 'owner1')).rejects.toThrow(
        'db down',
      );
    });

    it('is a no-op on an already confirmed booking', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...pending,
        bookingStatus: BookingStatus.CONFIRMED,
      });

      const result = await service.confirmBooking('b1', 'owner1');

      expect(result.bookingStatus).toBe(BookingStatus.CONFIRMED);
      expect(prisma.booking.updateMany).not.toHaveBeenCalled();
    });

    it('reports the winning state when a concurrent cancel got there first', async () => {
      prisma.booking.updateMany.mockResolvedValue({ count: 0 });
      prisma.booking.findUniqueOrThrow.mockResolvedValue({
        ...pending,
        bookingStatus: BookingStatus.CANCELLED,
      });

      await expectCode(
        service.confirmBooking('b1', 'owner1'),
        'BOOKING_INVALID_STATE',
      );
    });

    it('rejects confirming once the start has passed', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...pending,
        startAt: new Date(NOW.getTime() - HOUR),
      });

      await expectCode(
        service.confirmBooking('b1', 'owner1'),
        'BOOKING_INVALID_STATE',
      );
    });

    it('re-checks the listing: a deleted car cannot be confirmed', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...pending,
        car: { ...pending.car, deletedAt: new Date() },
      });

      await expectCode(
        service.confirmBooking('b1', 'owner1'),
        'CAR_UNAVAILABLE',
      );
    });

    it('re-checks the owner payout capability', async () => {
      prisma.stripeAccount.findUnique.mockResolvedValue({
        transfersActive: false,
      });

      await expectCode(
        service.confirmBooking('b1', 'owner1'),
        'CONNECT_ONBOARDING_INCOMPLETE',
      );
    });

    it('re-checks blocked slots added after the request', async () => {
      prisma.slot.findFirst.mockResolvedValue({ id: 'maintenance' });

      await expectCode(
        service.confirmBooking('b1', 'owner1'),
        'BOOKING_DATES_UNAVAILABLE',
      );
    });

    it('only the owner can confirm', async () => {
      await expect(service.confirmBooking('b1', 'renter1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('404s for an unknown booking', async () => {
      prisma.booking.findUnique.mockResolvedValue(null);
      await expect(service.confirmBooking('nope', 'owner1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('cancelBooking', () => {
    const booking = {
      id: 'b1',
      renterId: 'renter1',
      startAt: new Date('2026-09-10T12:00:00.000Z'),
      cancellationPolicy: CancellationPolicy.FLEXIBLE,
      car: { ownerId: 'owner1', cancellationPolicy: CancellationPolicy.STRICT },
      bookingStatus: BookingStatus.CONFIRMED,
    };

    beforeEach(() => {
      prisma.booking.findUnique.mockResolvedValue(booking);
    });

    it('uses the policy snapshotted on the booking, not the current listing', async () => {
      await service.cancelBooking('b1', 'renter1');

      expect(cancellationService.cancelWithRefund).toHaveBeenCalledWith(
        'b1',
        { ownerId: 'owner1', cancellationPolicy: CancellationPolicy.FLEXIBLE },
        booking.startAt,
        BookingActor.RENTER,
      );
    });

    it('records the owner as initiator when the owner cancels', async () => {
      await service.cancelBooking('b1', 'owner1');

      expect(cancellationService.cancelWithRefund).toHaveBeenCalledWith(
        'b1',
        expect.anything(),
        booking.startAt,
        BookingActor.OWNER,
      );
    });

    it('rejects when neither renter nor owner', async () => {
      await expect(service.cancelBooking('b1', 'someone-else')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it.each([
      BookingStatus.CANCELLED,
      BookingStatus.COMPLETED,
      BookingStatus.EXPIRED,
      BookingStatus.IN_PROGRESS,
    ])('rejects cancelling a %s booking', async (bookingStatus) => {
      prisma.booking.findUnique.mockResolvedValue({
        ...booking,
        bookingStatus,
      });

      await expectCode(
        service.cancelBooking('b1', 'renter1'),
        'BOOKING_INVALID_STATE',
      );
      expect(cancellationService.cancelWithRefund).not.toHaveBeenCalled();
    });
  });

  describe('pickUpBooking', () => {
    const confirmed = {
      id: 'b1',
      startAt: new Date(NOW.getTime() - HOUR),
      depositAmountCents: 30000,
      bookingStatus: BookingStatus.CONFIRMED,
      car: { ownerId: 'owner1' },
    };

    beforeEach(() => {
      prisma.booking.findUnique.mockResolvedValue(confirmed);
      prisma.payment.findUnique.mockResolvedValue({
        status: PaymentStatus.HELD,
      });
      prisma.deposit.findUnique.mockResolvedValue({
        status: DepositStatus.AUTHORIZED,
      });
      prisma.booking.findUniqueOrThrow.mockResolvedValue({
        ...confirmed,
        bookingStatus: BookingStatus.IN_PROGRESS,
      });
    });

    it('hands over a paid booking with a secured deposit', async () => {
      const result = await service.pickUpBooking('b1', 'owner1');

      expect(prisma.booking.updateMany).toHaveBeenCalledWith({
        where: { id: 'b1', bookingStatus: BookingStatus.CONFIRMED },
        data: { bookingStatus: BookingStatus.IN_PROGRESS, pickedUpAt: NOW },
      });
      expect(result.bookingStatus).toBe(BookingStatus.IN_PROGRESS);
    });

    it('refuses before the start', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...confirmed,
        startAt: new Date(NOW.getTime() + HOUR),
      });

      await expectCode(
        service.pickUpBooking('b1', 'owner1'),
        'BOOKING_NOT_STARTED',
      );
    });

    it('allows HANDOVER_EARLY_MINUTES before the start', async () => {
      config.get.mockImplementation((key: string, fallback: unknown) =>
        key === 'HANDOVER_EARLY_MINUTES' ? '90' : fallback,
      );
      prisma.booking.findUnique.mockResolvedValue({
        ...confirmed,
        startAt: new Date(NOW.getTime() + HOUR),
      });

      await expect(
        service.pickUpBooking('b1', 'owner1'),
      ).resolves.toBeDefined();
    });

    it('refuses an unpaid booking', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        status: PaymentStatus.CREATED,
      });

      await expectCode(
        service.pickUpBooking('b1', 'owner1'),
        'BOOKING_NOT_PAID',
      );
    });

    it('refuses when the deposit is not secured', async () => {
      prisma.deposit.findUnique.mockResolvedValue(null);

      await expectCode(
        service.pickUpBooking('b1', 'owner1'),
        'BOOKING_DEPOSIT_MISSING',
      );
    });

    it('does not require a deposit when the booking has none', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...confirmed,
        depositAmountCents: 0,
      });
      prisma.deposit.findUnique.mockResolvedValue(null);

      await expect(
        service.pickUpBooking('b1', 'owner1'),
      ).resolves.toBeDefined();
    });

    it('is a no-op when already in progress', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...confirmed,
        bookingStatus: BookingStatus.IN_PROGRESS,
      });

      await service.pickUpBooking('b1', 'owner1');
      expect(prisma.booking.updateMany).not.toHaveBeenCalled();
    });

    it('only the owner can hand over', async () => {
      await expect(service.pickUpBooking('b1', 'renter1')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('completeBooking', () => {
    const inProgress = {
      id: 'b1',
      startAt: new Date(NOW.getTime() - 48 * HOUR),
      bookingStatus: BookingStatus.IN_PROGRESS,
      car: { ownerId: 'owner1' },
    };

    beforeEach(() => {
      prisma.booking.findUnique.mockResolvedValue(inProgress);
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.HELD,
      });
      prisma.booking.findUniqueOrThrow.mockResolvedValue({
        ...inProgress,
        bookingStatus: BookingStatus.COMPLETED,
      });
    });

    it('completes and starts the dispute window from the return time', async () => {
      config.get.mockImplementation((key: string, fallback: unknown) =>
        key === 'PAYOUT_HOLD_HOURS' ? '48' : fallback,
      );

      await service.completeBooking('b1', 'owner1');

      expect(prisma.booking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { bookingStatus: BookingStatus.COMPLETED, returnedAt: NOW },
        }),
      );
      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'payment1' },
        data: { disputeWindowEndsAt: new Date(NOW.getTime() + 48 * HOUR) },
      });
    });

    it('schedules the deposit release for the end of the hold window, independent of the payout', async () => {
      config.get.mockImplementation((key: string, fallback: unknown) =>
        key === 'PAYOUT_HOLD_HOURS' ? '48' : fallback,
      );

      await service.completeBooking('b1', 'owner1');

      expect(depositsService.scheduleRelease).toHaveBeenCalledWith(
        'b1',
        new Date(NOW.getTime() + 48 * HOUR),
        prisma,
      );
    });

    it('refuses to complete a future booking (no premature payout)', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...inProgress,
        bookingStatus: BookingStatus.CONFIRMED,
        startAt: new Date(NOW.getTime() + 24 * HOUR),
      });

      await expectCode(
        service.completeBooking('b1', 'owner1'),
        'BOOKING_NOT_STARTED',
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('still accepts CONFIRMED once the rental has started', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...inProgress,
        bookingStatus: BookingStatus.CONFIRMED,
      });

      await expect(
        service.completeBooking('b1', 'owner1'),
      ).resolves.toBeDefined();
    });

    it.each([null, { id: 'payment1', status: PaymentStatus.FAILED }])(
      'refuses when the payment is not HELD (%p)',
      async (payment) => {
        prisma.payment.findUnique.mockResolvedValue(payment);

        await expectCode(
          service.completeBooking('b1', 'owner1'),
          'BOOKING_NOT_PAID',
        );
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('is a no-op on an already completed booking', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        ...inProgress,
        bookingStatus: BookingStatus.COMPLETED,
      });

      await service.completeBooking('b1', 'owner1');
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });

    it('does not reset the dispute window when it loses a concurrent complete', async () => {
      prisma.booking.updateMany.mockResolvedValue({ count: 0 });

      const result = await service.completeBooking('b1', 'owner1');

      expect(result.bookingStatus).toBe(BookingStatus.COMPLETED);
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });

    it.each([BookingStatus.PENDING, BookingStatus.CANCELLED])(
      'rejects completing a %s booking',
      async (bookingStatus) => {
        prisma.booking.findUnique.mockResolvedValue({
          ...inProgress,
          bookingStatus,
        });

        await expectCode(
          service.completeBooking('b1', 'owner1'),
          'BOOKING_INVALID_STATE',
        );
      },
    );

    it('only the owner can complete', async () => {
      await expect(service.completeBooking('b1', 'renter1')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('getBookingById', () => {
    const booking = {
      id: 'b1',
      renterId: 'renter1',
      car: { ownerId: 'owner1' },
      payment: null,
      deposit: null,
    };

    beforeEach(() => prisma.booking.findUnique.mockResolvedValue(booking));

    it('returns the booking for the renter who made it', async () => {
      await expect(service.getBookingById('b1', 'renter1')).resolves.toEqual(
        booking,
      );
    });

    it('returns the booking for the car owner', async () => {
      await expect(service.getBookingById('b1', 'owner1')).resolves.toEqual(
        booking,
      );
    });

    it('rejects a user who is neither the renter nor the owner', async () => {
      await expect(
        service.getBookingById('b1', 'someone-else'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('404s when the booking does not exist', async () => {
      prisma.booking.findUnique.mockResolvedValue(null);

      await expect(
        service.getBookingById('missing', 'renter1'),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
