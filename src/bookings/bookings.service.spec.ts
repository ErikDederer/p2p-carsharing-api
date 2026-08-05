import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { BookingsService } from './bookings.service';

describe('BookingsService — Connect payout gate', () => {
  let service: BookingsService;
  let prisma: {
    user: { findUnique: jest.Mock };
    car: { findUnique: jest.Mock };
    stripeAccount: { findUnique: jest.Mock };
    slot: { findFirst: jest.Mock };
    booking: { findFirst: jest.Mock; create: jest.Mock };
  };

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
      booking: { findFirst: jest.fn(), create: jest.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: prisma },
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
