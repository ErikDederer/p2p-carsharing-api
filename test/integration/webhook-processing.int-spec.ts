import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  BookingStatus,
  PaymentStatus,
  WebhookEventStatus,
} from '@prisma/client';
import Stripe from 'stripe';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { StripeSyncService } from 'src/payments/stripe-sync.service';
import { CancellationService } from 'src/refunds/cancellation.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { WebhookEventsRepository } from 'src/payments/webhook-events.repository';
import { WebhookProcessorService } from 'src/payments/webhook-processor.service';
import {
  createRenter,
  insertBooking,
  insertPayment,
  resetDatabase,
  seedMarketplace,
} from './fixtures';

const DAY = 24 * 60 * 60 * 1000;

describe('Webhook processing (PostgreSQL)', () => {
  const prisma = new PrismaService();
  const repo = new WebhookEventsRepository(prisma);
  const config = {
    get: (_k: string, fallback: unknown) => fallback,
  } as unknown as ConfigService;
  // Stripe reports the intent as succeeded for whatever id is asked.
  const stripe = {
    paymentIntents: {
      retrieve: jest.fn((id: string) =>
        Promise.resolve({
          id,
          amount: 10000,
          currency: 'eur',
          status: 'succeeded',
          metadata: { bookingId: currentBookingId },
          last_payment_error: null,
        }),
      ),
    },
  };
  const sync = new StripeSyncService(
    stripe as unknown as Stripe,
    prisma,
    new LedgerRepository(prisma),
    { refundLatePayment: jest.fn() } as unknown as CancellationService,
    new NotificationsService(prisma),
  );
  const processor = new WebhookProcessorService(
    repo,
    sync,
    config,
    {} as SchedulerRegistry,
  );

  let currentBookingId: string;
  let paymentId: string;

  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    await resetDatabase(prisma);
    const { car } = await seedMarketplace(prisma);
    const renter = await createRenter(prisma);
    const booking = await insertBooking(prisma, {
      carId: car.id,
      renterId: renter.id,
      startAt: new Date(Date.now() + 10 * DAY),
      endAt: new Date(Date.now() + 12 * DAY),
      bookingStatus: BookingStatus.CONFIRMED,
    });
    currentBookingId = booking.id;
    paymentId = (
      await insertPayment(prisma, {
        bookingId: booking.id,
        stripePaymentIntentId: 'pi_int_1',
      })
    ).id;
  });

  const record = (stripeEventId: string) =>
    repo.recordOnce({
      stripeEventId,
      type: 'payment_intent.succeeded',
      objectId: 'pi_int_1',
      payload: { id: stripeEventId },
    });

  async function captureEntries() {
    return prisma.ledgerEntry.count({
      where: { refType: 'PAYMENT', refId: paymentId },
    });
  }

  it('stores a redelivered event once and reports it as duplicate', async () => {
    const first = await record('evt_dup');
    const second = await record('evt_dup');

    expect(first.duplicate).toBe(false);
    expect(second).toEqual({ ...first, duplicate: true });
    expect(await prisma.webhookEvent.count()).toBe(1);
  });

  it('lets only one of several concurrent workers process an event', async () => {
    const { id } = await record('evt_race');
    stripe.paymentIntents.retrieve.mockClear();

    await Promise.all([
      processor.process(id),
      processor.process(id),
      processor.process(id),
    ]);

    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledTimes(1);
    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe(WebhookEventStatus.PROCESSED);
    expect(row.attempts).toBe(1);
  });

  it('writes the capture to the ledger exactly once for two different events of the same payment', async () => {
    const a = await record('evt_a');
    const b = await record('evt_b');

    await Promise.all([processor.process(a.id), processor.process(b.id)]);
    // whichever lost the compare-and-set is retried later
    await processor.processDue(new Date(Date.now() + 2 * 60 * 60 * 1000));

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });
    expect(payment.status).toBe(PaymentStatus.HELD);
    expect(await captureEntries()).toBe(2); // one DEBIT + one CREDIT line
  });

  it('reclaims an event whose worker died mid-processing', async () => {
    const { id } = await record('evt_crash');
    // Simulate a crashed worker: claimed, lock already expired
    await prisma.webhookEvent.update({
      where: { id },
      data: {
        status: WebhookEventStatus.PROCESSING,
        lockedUntil: new Date(Date.now() - 1000),
        attempts: 1,
      },
    });

    await processor.processDue(new Date());

    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe(WebhookEventStatus.PROCESSED);
    expect(row.attempts).toBe(2);
  });

  it('keeps a failed event and applies it on retry once the Payment row exists', async () => {
    await prisma.payment.delete({ where: { id: paymentId } });
    const { id } = await record('evt_early');

    await processor.process(id);
    let row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe(WebhookEventStatus.FAILED);
    expect(row.error).toMatch(/No Payment row yet/);

    paymentId = (
      await insertPayment(prisma, {
        bookingId: currentBookingId,
        stripePaymentIntentId: 'pi_int_1',
      })
    ).id;
    await processor.processDue(new Date(Date.now() + 2 * 60 * 1000));

    row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe(WebhookEventStatus.PROCESSED);
    await expect(
      prisma.payment.findUniqueOrThrow({ where: { id: paymentId } }),
    ).resolves.toMatchObject({ status: PaymentStatus.HELD });
  });
});
