import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus, PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { CancellationService } from 'src/refunds/cancellation.service';
import { BookingsService } from './bookings.service';

describe('BookingsService — Connect payout gate', () => {
  let service: BookingsService;
  let prisma: {
    user: { findUnique: jest.Mock };
    car: { findUnique: jest.Mock };
    stripeAccount: { findUnique: jest.Mock };
    slot: { findFirst: jest.Mock };
    booking: { findFirst: jest.Mock; create: jest.Mock; findUnique: jest.Mock };
    payment: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };
  let config: { get: jest.Mock };

  const car = {
    id: 'car1',
    ownerId: 'owner1',
    pricePerDay: 50,
    deposit: 100,
  };

  beforeEach(async () => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ phone: '+491234' }) },
      car: { findUnique: jest.fn().mockResolvedValue(car) },
      stripeAccount: { findUnique: jest.fn() },
      slot: { findFirst: jest.fn() },
      booking: {
        findFirst: jest.fn(),
        create: jest.fn(),
        findUnique: jest.fn(),
      },
      payment: { findUnique: jest.fn() },
      $transaction: jest.fn(),
    };
    config = { get: jest.fn((_key: string, fallback: unknown) => fallback) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: CancellationService, useValue: {} },
      ],
    }).compile();

    service = module.get(BookingsService);
  });

  const dto = {
    carId: 'car1',
    startAt: '2026-09-01T10:00:00.000Z',
    endAt: '2026-09-03T10:00:00.000Z',
  };

  it('blocks the booking when the owner has no Stripe account at all', async () => {
    prisma.stripeAccount.findUnique.mockResolvedValue(null);

    await expect(service.createBooking('renter1', dto)).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.slot.findFirst).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it('blocks the booking when transfers capability is not active', async () => {
    prisma.stripeAccount.findUnique.mockResolvedValue({
      transfersActive: false,
    });

    await expect(service.createBooking('renter1', dto)).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it('proceeds past the gate when transfers capability is active', async () => {
    prisma.stripeAccount.findUnique.mockResolvedValue({
      transfersActive: true,
    });
    prisma.slot.findFirst.mockResolvedValueOnce({
      id: 'slot1',
      dateFrom: new Date('2026-08-01'),
      dateTo: new Date('2026-09-30'),
    });
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.booking.create.mockResolvedValue({ id: 'booking1' });

    await service.createBooking('renter1', dto);

    expect(prisma.booking.create).toHaveBeenCalledTimes(1);
  });
});

describe('BookingsService — completeBooking payout hook', () => {
  let service: BookingsService;
  let prisma: {
    booking: { findUnique: jest.Mock; update: jest.Mock };
    payment: { findUnique: jest.Mock; update: jest.Mock };
    $transaction: jest.Mock;
  };
  let config: { get: jest.Mock };

  const booking = {
    id: 'booking1',
    car: { ownerId: 'owner1' },
    bookingStatus: BookingStatus.CONFIRMED,
  };

  beforeEach(async () => {
    prisma = {
      booking: {
        findUnique: jest.fn().mockResolvedValue(booking),
        update: jest.fn(),
      },
      payment: { findUnique: jest.fn(), update: jest.fn() },
      $transaction: jest
        .fn()
        .mockImplementation((ops: unknown[]) => Promise.resolve(ops)),
    };
    config = { get: jest.fn((_key: string, fallback: unknown) => fallback) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: CancellationService, useValue: {} },
      ],
    }).compile();

    service = module.get(BookingsService);
  });

  it('refuses to complete a booking whose payment is not HELD', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);

    await expect(service.completeBooking('booking1', 'owner1')).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses to complete a booking whose payment failed', async () => {
    prisma.payment.findUnique.mockResolvedValue({
      id: 'payment1',
      status: PaymentStatus.FAILED,
    });

    await expect(service.completeBooking('booking1', 'owner1')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('sets the dispute window using PAYOUT_HOLD_HOURS once paid', async () => {
    prisma.payment.findUnique.mockResolvedValue({
      id: 'payment1',
      status: PaymentStatus.HELD,
    });
    config.get.mockImplementation((key: string, fallback: unknown) =>
      key === 'PAYOUT_HOLD_HOURS' ? '48' : fallback,
    );

    const before = Date.now();
    await service.completeBooking('booking1', 'owner1');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const paymentUpdateCall = prisma.payment.update.mock.calls[0][0];
    const disputeWindowEndsAt: Date =
      paymentUpdateCall.data.disputeWindowEndsAt;
    const expectedMs = before + 48 * 60 * 60 * 1000;
    expect(Math.abs(disputeWindowEndsAt.getTime() - expectedMs)).toBeLessThan(
      5000,
    );
  });
});

describe('BookingsService — cancelBooking', () => {
  let service: BookingsService;
  let prisma: { booking: { findUnique: jest.Mock } };
  let cancellationService: { cancelWithRefund: jest.Mock };

  const booking = {
    id: 'booking1',
    renterId: 'renter1',
    startAt: new Date('2026-09-10T12:00:00.000Z'),
    car: { ownerId: 'owner1', cancellationPolicy: 'MODERATE' },
    bookingStatus: BookingStatus.CONFIRMED,
  };

  beforeEach(async () => {
    prisma = { booking: { findUnique: jest.fn().mockResolvedValue(booking) } };
    cancellationService = { cancelWithRefund: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: CancellationService, useValue: cancellationService },
      ],
    }).compile();

    service = module.get(BookingsService);
  });

  it('rejects when neither renter nor owner', async () => {
    await expect(
      service.cancelBooking('booking1', 'someone-else'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects cancelling an already CANCELLED booking', async () => {
    prisma.booking.findUnique.mockResolvedValue({
      ...booking,
      bookingStatus: BookingStatus.CANCELLED,
    });

    await expect(service.cancelBooking('booking1', 'renter1')).rejects.toThrow(
      BadRequestException,
    );
    expect(cancellationService.cancelWithRefund).not.toHaveBeenCalled();
  });

  it('delegates to CancellationService with the car policy and start date', async () => {
    cancellationService.cancelWithRefund.mockResolvedValue({
      id: 'booking1',
      bookingStatus: BookingStatus.CANCELLED,
    });

    await service.cancelBooking('booking1', 'renter1');

    expect(cancellationService.cancelWithRefund).toHaveBeenCalledWith(
      'booking1',
      booking.car,
      booking.startAt,
    );
  });

  it('allows the owner to cancel too', async () => {
    cancellationService.cancelWithRefund.mockResolvedValue({});

    await service.cancelBooking('booking1', 'owner1');

    expect(cancellationService.cancelWithRefund).toHaveBeenCalledTimes(1);
  });
});

describe('BookingsService — getBookingById', () => {
  let service: BookingsService;
  let prisma: { booking: { findUnique: jest.Mock } };

  const booking = {
    id: 'booking1',
    renterId: 'renter1',
    car: { ownerId: 'owner1' },
    payment: null,
    deposit: null,
  };

  beforeEach(async () => {
    prisma = { booking: { findUnique: jest.fn().mockResolvedValue(booking) } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: CancellationService, useValue: {} },
      ],
    }).compile();

    service = module.get(BookingsService);
  });

  it('returns the booking for the renter who made it', async () => {
    await expect(
      service.getBookingById('booking1', 'renter1'),
    ).resolves.toEqual(booking);
  });

  it('returns the booking for the car owner', async () => {
    await expect(service.getBookingById('booking1', 'owner1')).resolves.toEqual(
      booking,
    );
  });

  it('rejects a user who is neither the renter nor the owner', async () => {
    await expect(
      service.getBookingById('booking1', 'someone-else'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('404s when the booking does not exist', async () => {
    prisma.booking.findUnique.mockResolvedValue(null);

    await expect(service.getBookingById('missing', 'renter1')).rejects.toThrow(
      NotFoundException,
    );
  });
});
