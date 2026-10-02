import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  BookingActor,
  BookingStatus,
  CancellationPolicy,
  PaymentStatus,
  TransferKind,
  TransferStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsService } from 'src/deposits/deposits.service';
import { PayoutsRepository } from 'src/payouts/payouts.repository';
import { CancellationService } from 'src/refunds/cancellation.service';
import { RefundsProcessor } from 'src/refunds/refunds-processor.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import {
  createRenter,
  insertBooking,
  insertPayment,
  resetDatabase,
  seedMarketplace,
} from './fixtures';

const HOUR = 60 * 60 * 1000;

describe('Cancellation & refunds (PostgreSQL)', () => {
  const prisma = new PrismaService();
  const config = {
    get: (_k: string, f: unknown) => f,
  } as unknown as ConfigService;
  let refundSeq = 0;
  const stripe = {
    refunds: {
      create: jest.fn(async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { id: `re_${++refundSeq}`, status: 'pending' };
      }),
      list: jest.fn().mockResolvedValue({ data: [] }),
    },
    paymentIntents: { cancel: jest.fn().mockResolvedValue({}) },
  };
  const ledger = new LedgerRepository(prisma);
  const refunds = new RefundsProcessor(
    stripe as unknown as Stripe,
    prisma,
    ledger,
    config,
    {} as SchedulerRegistry,
  );
  const service = new CancellationService(
    stripe as unknown as Stripe,
    prisma,
    ledger,
    config,
    { releaseNow: () => Promise.resolve() } as unknown as DepositsService,
    refunds,
    new NotificationsService(prisma),
  );

  let bookingId: string;
  let ownerId: string;
  let carId: string;
  let paymentId: string;

  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    jest.clearAllMocks();
    await resetDatabase(prisma);
    const seeded = await seedMarketplace(prisma);
    ownerId = seeded.owner.id;
    carId = seeded.car.id;
    const renter = await createRenter(prisma);
    bookingId = (
      await insertBooking(prisma, {
        carId,
        renterId: renter.id,
        startAt: new Date(Date.now() + 48 * HOUR),
        endAt: new Date(Date.now() + 96 * HOUR),
        bookingStatus: BookingStatus.CONFIRMED,
      })
    ).id;
    paymentId = (
      await prisma.payment.update({
        where: {
          id: (
            await insertPayment(prisma, {
              bookingId,
              stripePaymentIntentId: 'pi_c1',
            })
          ).id,
        },
        data: { status: PaymentStatus.HELD },
      })
    ).id;
  });

  const cancel = (initiator: BookingActor) =>
    service.cancelWithRefund(
      bookingId,
      { ownerId, cancellationPolicy: CancellationPolicy.MODERATE },
      new Date(Date.now() + 48 * HOUR),
      initiator,
    );

  it('five concurrent cancels produce exactly one refund and one owner debt', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => cancel(BookingActor.RENTER)),
    );

    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    // MODERATE, 48h before start: 50% of 10000 refunded
    const rows = await prisma.refund.findMany({ where: { paymentId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: 5000, status: 'pending' });
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1);

    const transfers = await prisma.transferRecord.findMany({
      where: { bookingId },
    });
    expect(transfers).toEqual([
      expect.objectContaining({
        kind: TransferKind.CANCELLATION_FEE,
        amountOwner: 2500,
        amountPlatform: 2500,
        status: TransferStatus.PENDING,
      }),
    ]);
  });

  it('owner cancel refunds 100% and creates no fee', async () => {
    await cancel(BookingActor.OWNER);

    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    expect(booking.cancelledBy).toBe(BookingActor.OWNER);
    await expect(
      prisma.refund.findMany({ where: { paymentId } }),
    ).resolves.toEqual([expect.objectContaining({ amount: 10000 })]);
    expect(await prisma.transferRecord.count()).toBe(0);
  });

  it('keeps the refund requested (not lost) when Stripe is down, and submits it on retry', async () => {
    stripe.refunds.create.mockRejectedValueOnce(new Error('stripe down'));

    await cancel(BookingActor.OWNER);
    let [row] = await prisma.refund.findMany({ where: { paymentId } });
    expect(row).toMatchObject({
      status: 'requested',
      lastError: 'stripe down',
    });

    await refunds.processDue(new Date(Date.now() + HOUR));
    [row] = await prisma.refund.findMany({ where: { paymentId } });
    expect(row.status).toBe('pending');
    expect(row.stripeRefundId).toMatch(/^re_/);
  });

  it('refunds a late payment exactly once even if the event is applied twice', async () => {
    await prisma.booking.update({
      where: { id: bookingId },
      data: { bookingStatus: BookingStatus.EXPIRED },
    });

    await Promise.all([
      service.refundLatePayment(paymentId),
      service.refundLatePayment(paymentId),
    ]);

    await expect(
      prisma.refund.findMany({ where: { paymentId } }),
    ).resolves.toEqual([
      expect.objectContaining({
        amount: 10000,
        reason: 'paid_after_cancellation',
      }),
    ]);
  });

  it('dead-lettered and backed-off transfers do not block new payouts', async () => {
    const repo = new PayoutsRepository(prisma);
    const now = new Date();
    // 3 problematic transfers on other bookings
    for (const status of [
      TransferStatus.DEAD_LETTER,
      TransferStatus.FAILED,
      TransferStatus.FAILED,
    ]) {
      const renter = await createRenter(prisma);
      const b = await insertBooking(prisma, {
        carId,
        renterId: renter.id,
        startAt: new Date(Date.now() - 96 * HOUR - Math.random() * HOUR),
        endAt: new Date(Date.now() - 72 * HOUR),
        bookingStatus: BookingStatus.COMPLETED,
      });
      const p = await insertPayment(prisma, {
        bookingId: b.id,
        stripePaymentIntentId: `pi_${b.id}`,
      });
      await prisma.payment.update({
        where: { id: p.id },
        data: {
          status: PaymentStatus.HELD,
          disputeWindowEndsAt: new Date(Date.now() - 2 * HOUR),
        },
      });
      await prisma.transferRecord.create({
        data: {
          bookingId: b.id,
          amountOwner: 1,
          amountPlatform: 1,
          status,
          attempts: 3,
          nextAttemptAt: new Date(Date.now() + HOUR),
        },
      });
    }
    // the payout that must not be starved
    await prisma.booking.update({
      where: { id: bookingId },
      data: { bookingStatus: BookingStatus.COMPLETED },
    });
    await prisma.payment.update({
      where: { id: paymentId },
      data: { disputeWindowEndsAt: new Date(Date.now() - HOUR) },
    });

    const due = await repo.findDuePayments(now, 1);
    expect(due.map((p) => p.id)).toEqual([paymentId]);
    expect(
      await repo.findDueTransfers(now, new Date(now.getTime() - HOUR)),
    ).toEqual([]);
  });
});
