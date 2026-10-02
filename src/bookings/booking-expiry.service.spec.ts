import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  BookingActor,
  BookingStatus,
  DepositStatus,
  PaymentStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { BookingExpiryService } from './booking-expiry.service';
import { DepositsService } from 'src/deposits/deposits.service';
import { NotificationsService } from 'src/notifications/notifications.service';

describe('BookingExpiryService', () => {
  const now = new Date('2026-08-01T12:00:00.000Z');
  let service: BookingExpiryService;
  let stripe: { paymentIntents: { cancel: jest.Mock; retrieve: jest.Mock } };
  let prisma: {
    booking: { updateMany: jest.Mock; findMany: jest.Mock };
    payment: { updateMany: jest.Mock };
    deposit: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };

  let pendingRows: object[] = [];
  let overdueRows: object[] = [];
  const car = { brand: 'VW', model: 'Golf' };
  const overdue = (patch: object = {}) => ({
    id: 'b1',
    renterId: 'renter1',
    startAt: new Date('2026-08-03T12:00:00Z'),
    endAt: new Date('2026-08-05T12:00:00Z'),
    car,
    bookingStatus: BookingStatus.CONFIRMED,
    payment: {
      id: 'pay1',
      stripePaymentIntentId: 'pi_rent',
      status: PaymentStatus.CREATED,
    },
    deposit: null,
    ...patch,
  });

  let depositsService: { scheduleRelease: jest.Mock };
  let notifications: { enqueue: jest.Mock };

  beforeEach(() => {
    pendingRows = [];
    overdueRows = [];
    depositsService = { scheduleRelease: jest.fn() };
    notifications = { enqueue: jest.fn() };
    stripe = {
      paymentIntents: {
        cancel: jest.fn().mockResolvedValue({ status: 'canceled' }),
        retrieve: jest.fn(),
      },
    };
    prisma = {
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn((args: { where: { bookingStatus: string } }) =>
          Promise.resolve(
            args.where.bookingStatus === BookingStatus.PENDING
              ? pendingRows
              : overdueRows,
          ),
        ),
      },
      payment: { updateMany: jest.fn() },
      deposit: { updateMany: jest.fn() },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    service = new BookingExpiryService(
      stripe as unknown as Stripe,
      prisma as unknown as PrismaService,
      { get: jest.fn() } as unknown as ConfigService,
      {} as SchedulerRegistry,
      depositsService as unknown as DepositsService,
      notifications as unknown as NotificationsService,
    );
  });

  it('expires PENDING requests whose start has passed and tells the renter', async () => {
    pendingRows = [overdue({ bookingStatus: BookingStatus.PENDING })];

    await service.run(now);

    expect(prisma.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'b1', bookingStatus: BookingStatus.PENDING },
      data: {
        bookingStatus: BookingStatus.EXPIRED,
        cancelledAt: now,
        cancelledBy: BookingActor.SYSTEM,
        cancellationReason: 'request_not_answered',
      },
    });
    expect(notifications.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'renter1',
        type: 'BOOKING_EXPIRED',
        dedupeKey: 'booking-expired:b1',
      }),
      prisma,
    );
  });

  it('only selects overdue bookings whose payment provably has not gone through', async () => {
    await service.run(now);

    const { where } = prisma.booking.findMany.mock.calls[1][0] as {
      where: { OR: unknown[] };
    };
    expect(where).toMatchObject({
      bookingStatus: BookingStatus.CONFIRMED,
      paymentDueAt: { lte: now },
    });
    expect(JSON.stringify(where.OR)).not.toContain(PaymentStatus.HELD);
    expect(JSON.stringify(where.OR)).not.toContain(PaymentStatus.PROCESSING);
  });

  it('cancels the open PaymentIntent, then expires the booking and frees the dates', async () => {
    overdueRows = [overdue()];

    await service.run(now);

    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith(
      'pi_rent',
      {},
      expect.objectContaining({ idempotencyKey: expect.any(String) as string }),
    );
    expect(prisma.booking.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'b1', bookingStatus: BookingStatus.CONFIRMED },
      data: expect.objectContaining({
        bookingStatus: BookingStatus.EXPIRED,
        cancellationReason: 'payment_timeout',
      }) as object,
    });
    expect(prisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: PaymentStatus.CANCELED } }),
    );
  });

  it('keeps the dates when the renter is paying right now (cancel fails, PI not canceled)', async () => {
    overdueRows = [overdue()];
    stripe.paymentIntents.cancel.mockRejectedValue(
      new Error(
        'You cannot cancel this PaymentIntent because it has a status of succeeded',
      ),
    );
    stripe.paymentIntents.retrieve.mockResolvedValue({ status: 'succeeded' });

    await service.run(now);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('treats an already-canceled PaymentIntent as safe to expire', async () => {
    overdueRows = [overdue()];
    stripe.paymentIntents.cancel.mockRejectedValue(
      new Error('already canceled'),
    );
    stripe.paymentIntents.retrieve.mockResolvedValue({ status: 'canceled' });

    await service.run(now);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('expires a booking that never started checkout without calling Stripe', async () => {
    overdueRows = [overdue({ payment: null })];

    await service.run(now);

    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('schedules any deposit for release instead of blocking the expiry on it', async () => {
    overdueRows = [
      overdue({
        payment: null,
        deposit: {
          id: 'dep1',
          stripePaymentIntentId: 'pi_dep',
          status: DepositStatus.AUTHORIZED,
        },
      }),
    ];

    await service.run(now);

    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(depositsService.scheduleRelease).toHaveBeenCalledWith(
      'b1',
      now,
      prisma,
    );
  });

  it('one failing booking does not stop the rest of the batch', async () => {
    overdueRows = [
      overdue({ id: 'broken' }),
      overdue({ id: 'ok', payment: null }),
    ];
    stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('network'));
    stripe.paymentIntents.retrieve.mockRejectedValueOnce(new Error('network'));

    await service.run(now);

    expect(prisma.booking.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'ok', bookingStatus: BookingStatus.CONFIRMED },
      }),
    );
  });
});
