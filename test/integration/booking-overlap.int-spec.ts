import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { BookingStatus } from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { BookingsService } from 'src/bookings/bookings.service';
import { BookingExpiryService } from 'src/bookings/booking-expiry.service';
import { CancellationService } from 'src/refunds/cancellation.service';
import { DepositsService } from 'src/deposits/deposits.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import {
  createRenter,
  insertBooking,
  resetDatabase,
  seedMarketplace,
} from './fixtures';

const DAY = 24 * 60 * 60 * 1000;
const inDays = (d: number) => new Date(Date.now() + d * DAY);

describe('Booking double-booking guard (PostgreSQL)', () => {
  const prisma = new PrismaService();
  const config = {
    get: (_key: string, fallback: unknown) => fallback,
  } as unknown as ConfigService;
  const service = new BookingsService(
    prisma,
    config,
    {} as CancellationService,
    {} as DepositsService,
    { enqueue: () => Promise.resolve() } as unknown as NotificationsService,
  );

  let carId: string;
  let ownerId: string;

  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    const seeded = await seedMarketplace(prisma);
    carId = seeded.car.id;
    ownerId = seeded.owner.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function twoOverlappingRequests() {
    const [r1, r2] = await Promise.all([
      createRenter(prisma),
      createRenter(prisma),
    ]);
    const a = await insertBooking(prisma, {
      carId,
      renterId: r1.id,
      startAt: inDays(10),
      endAt: inDays(13),
    });
    const b = await insertBooking(prisma, {
      carId,
      renterId: r2.id,
      startAt: inDays(12),
      endAt: inDays(15),
    });
    return [a, b];
  }

  it('lets exactly one of two concurrent overlapping confirmations win', async () => {
    // Repeated so the race really happens rather than passing by luck of
    // scheduling on a single attempt.
    for (let round = 0; round < 5; round++) {
      await resetDatabase(prisma);
      const seeded = await seedMarketplace(prisma);
      carId = seeded.car.id;
      ownerId = seeded.owner.id;
      const [a, b] = await twoOverlappingRequests();

      const results = await Promise.allSettled([
        service.confirmBooking(a.id, ownerId),
        service.confirmBooking(b.id, ownerId),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(
        (rejected[0].reason as { getResponse(): unknown }).getResponse(),
      ).toMatchObject({ code: 'BOOKING_DATES_UNAVAILABLE' });

      const confirmed = await prisma.booking.count({
        where: { carId, bookingStatus: BookingStatus.CONFIRMED },
      });
      expect(confirmed).toBe(1);
    }
  });

  it('allows back-to-back bookings (end == next start)', async () => {
    const [r1, r2] = [await createRenter(prisma), await createRenter(prisma)];
    const first = await insertBooking(prisma, {
      carId,
      renterId: r1.id,
      startAt: inDays(10),
      endAt: inDays(12),
    });
    const second = await insertBooking(prisma, {
      carId,
      renterId: r2.id,
      startAt: inDays(12),
      endAt: inDays(14),
    });

    await service.confirmBooking(first.id, ownerId);
    await expect(
      service.confirmBooking(second.id, ownerId),
    ).resolves.toMatchObject({ bookingStatus: BookingStatus.CONFIRMED });
  });

  it('enforces the guard in the database even when the service is bypassed', async () => {
    const renter = await createRenter(prisma);
    await insertBooking(prisma, {
      carId,
      renterId: renter.id,
      startAt: inDays(10),
      endAt: inDays(13),
      bookingStatus: BookingStatus.CONFIRMED,
    });

    await expect(
      insertBooking(prisma, {
        carId,
        renterId: renter.id,
        startAt: inDays(11),
        endAt: inDays(12),
        bookingStatus: BookingStatus.IN_PROGRESS,
      }),
    ).rejects.toThrow();
  });

  it('does not let PENDING, CANCELLED or EXPIRED bookings block the dates', async () => {
    const renter = await createRenter(prisma);
    for (const bookingStatus of [
      BookingStatus.PENDING,
      BookingStatus.CANCELLED,
      BookingStatus.EXPIRED,
    ]) {
      await insertBooking(prisma, {
        carId,
        renterId: renter.id,
        startAt: inDays(10),
        endAt: inDays(13),
        bookingStatus,
      });
    }
    const other = await createRenter(prisma);
    const b = await insertBooking(prisma, {
      carId,
      renterId: other.id,
      startAt: inDays(10),
      endAt: inDays(13),
    });

    await expect(service.confirmBooking(b.id, ownerId)).resolves.toMatchObject({
      bookingStatus: BookingStatus.CONFIRMED,
    });
  });

  it('rejects an inverted date range at the database level', async () => {
    const renter = await createRenter(prisma);
    await expect(
      insertBooking(prisma, {
        carId,
        renterId: renter.id,
        startAt: inDays(5),
        endAt: inDays(4),
      }),
    ).rejects.toThrow();
  });

  it('frees the dates once an unpaid confirmed booking expires', async () => {
    const [a, b] = await twoOverlappingRequests();
    await service.confirmBooking(a.id, ownerId);
    // Simulate the payment deadline having passed
    await prisma.booking.update({
      where: { id: a.id },
      data: { paymentDueAt: new Date(Date.now() - 60_000) },
    });

    const expiry = new BookingExpiryService(
      { paymentIntents: {} } as unknown as Stripe,
      prisma,
      config,
      {} as SchedulerRegistry,
      {
        scheduleRelease: () => Promise.resolve(),
      } as unknown as DepositsService,
      new NotificationsService(prisma),
    );
    await expiry.run();

    await expect(
      prisma.booking.findUniqueOrThrow({ where: { id: a.id } }),
    ).resolves.toMatchObject({
      bookingStatus: BookingStatus.EXPIRED,
      cancellationReason: 'payment_timeout',
    });
    await expect(service.confirmBooking(b.id, ownerId)).resolves.toMatchObject({
      bookingStatus: BookingStatus.CONFIRMED,
    });
  });
});
