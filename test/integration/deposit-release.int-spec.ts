import { ConfigService } from '@nestjs/config';
import {
  BookingStatus,
  DepositHoldStrategy,
  DepositStatus,
  PaymentStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsRepository } from 'src/deposits/deposits.repository';
import { DepositsService } from 'src/deposits/deposits.service';
import {
  createRenter,
  insertBooking,
  insertPayment,
  resetDatabase,
  seedMarketplace,
} from './fixtures';

const DAY = 24 * 60 * 60 * 1000;

describe('Deposit release (PostgreSQL)', () => {
  const prisma = new PrismaService();
  const repo = new DepositsRepository(prisma);
  const stripe = {
    paymentIntents: {
      retrieve: jest.fn(),
      cancel: jest.fn(),
      capture: jest.fn(),
    },
    refunds: { create: jest.fn() },
  };
  const service = new DepositsService(
    stripe as unknown as Stripe,
    repo,
    prisma,
    { get: (_k: string, f: unknown) => f } as unknown as ConfigService,
    new LedgerRepository(prisma),
  );

  let bookingId: string;
  let depositId: string;

  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    jest.clearAllMocks();
    // Slow Stripe calls widen the race window
    stripe.paymentIntents.retrieve.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { status: 'requires_capture', currency: 'eur' };
    });
    stripe.paymentIntents.cancel.mockResolvedValue({ status: 'canceled' });
    stripe.paymentIntents.capture.mockResolvedValue({ status: 'succeeded' });

    await resetDatabase(prisma);
    const { car } = await seedMarketplace(prisma);
    const renter = await createRenter(prisma);
    const booking = await insertBooking(prisma, {
      carId: car.id,
      renterId: renter.id,
      startAt: new Date(Date.now() - 3 * DAY),
      endAt: new Date(Date.now() - DAY),
      bookingStatus: BookingStatus.COMPLETED,
    });
    bookingId = booking.id;
    await insertPayment(prisma, {
      bookingId,
      stripePaymentIntentId: 'pi_rent',
    });
    depositId = (
      await prisma.deposit.create({
        data: {
          bookingId,
          stripePaymentIntentId: 'pi_dep',
          amount: 30000,
          status: DepositStatus.AUTHORIZED,
          holdStrategy: DepositHoldStrategy.AUTH_HOLD,
          authorizationExpiresAt: new Date(Date.now() + 3 * DAY),
          releaseDueAt: new Date(Date.now() - 60_000),
        },
      })
    ).id;
  });

  it('finds due deposits but skips those under an open claim/dispute', async () => {
    expect(await repo.findDueForRelease(new Date(), 10)).toEqual([
      { id: depositId },
    ]);

    await prisma.payment.update({
      where: { bookingId },
      data: { status: PaymentStatus.ON_HOLD },
    });
    expect(await repo.findDueForRelease(new Date(), 10)).toEqual([]);
  });

  it('releases exactly once when several workers run at the same time', async () => {
    await Promise.all([
      service.processRelease(depositId),
      service.processRelease(depositId),
      service.processRelease(depositId),
    ]);

    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(1);
    const deposit = await prisma.deposit.findUniqueOrThrow({
      where: { id: depositId },
      include: { actions: true },
    });
    expect(deposit.status).toBe(DepositStatus.RELEASED);
    expect(deposit.lockedUntil).toBeNull();
    expect(deposit.actions.map((a) => a.type)).toEqual(['RELEASED']);
  });

  it('never both captures and releases when an admin claim races the release job', async () => {
    const results = await Promise.allSettled([
      service.captureForDamage(bookingId, 5000, 'broken mirror', 'admin-1'),
      service.processRelease(depositId),
    ]);

    const captured = stripe.paymentIntents.capture.mock.calls.length;
    const released = stripe.paymentIntents.cancel.mock.calls.length;
    expect(captured + released).toBe(1);

    const deposit = await prisma.deposit.findUniqueOrThrow({
      where: { id: depositId },
    });
    if (captured) {
      expect(deposit).toMatchObject({
        status: DepositStatus.CAPTURED,
        capturedAmount: 5000,
      });
    } else {
      expect(deposit.status).toBe(DepositStatus.RELEASED);
      // the admin got a clear "busy"/"resolved" error, not a silent no-op
      expect(results[0].status).toBe('rejected');
    }
  });

  it('keeps the money on the ledger balanced through capture', async () => {
    await service.captureForDamage(bookingId, 5000, 'broken mirror', 'admin-1');

    const lines = await prisma.ledgerEntry.findMany({
      where: { refId: depositId },
    });
    const debit = lines
      .filter((l) => l.direction === 'DEBIT')
      .reduce((n, l) => n + l.amount, 0);
    const credit = lines
      .filter((l) => l.direction === 'CREDIT')
      .reduce((n, l) => n + l.amount, 0);
    expect(debit).toBe(5000);
    expect(credit).toBe(5000);
  });
});
