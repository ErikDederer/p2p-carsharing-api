import { BookingStatus, CancellationPolicy, PeriodType } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { resolveTestDatabase } from './test-database';

const TABLES = [
  'notifications',
  'auth_tokens',
  'deposit_actions',
  'ledger_entries',
  'webhook_events',
  'refunds',
  'transfer_records',
  'deposits',
  'payments',
  'bookings',
  'slots',
  'car_photos',
  'cars',
  'stripe_accounts',
  'refresh_tokens',
  'users',
];

// Raw SQL is NOT rewritten by the adapter's schema option, so every table
// is qualified with the (guarded, non-public) test schema explicitly.
export async function resetDatabase(prisma: PrismaService) {
  const { schema } = resolveTestDatabase();
  const list = TABLES.map((t) => `"${schema}"."${t}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`);
}

let seq = 0;
const uniq = () => `${Date.now()}-${++seq}`;

export async function seedMarketplace(prisma: PrismaService) {
  const owner = await prisma.user.create({
    data: {
      email: `owner-${uniq()}@example.test`,
      hashed: 'x',
      phone: '+490000001',
    },
  });
  await prisma.stripeAccount.create({
    data: {
      userId: owner.id,
      stripeAccountId: `acct_test_${uniq()}`,
      transfersActive: true,
    },
  });
  const car = await prisma.car.create({
    data: {
      ownerId: owner.id,
      brand: 'VW',
      model: 'Golf',
      year: 2022,
      fuelType: 'petrol',
      transmission: 'manual',
      pricePerDay: '50.00',
      deposit: '300.00',
      address: 'Berlin',
      lat: '52.52',
      lng: '13.40',
      cancellationPolicy: CancellationPolicy.MODERATE,
    },
  });
  await prisma.slot.create({
    data: {
      carId: car.id,
      dateFrom: new Date('2026-01-01T00:00:00Z'),
      dateTo: new Date('2030-01-01T00:00:00Z'),
      periodType: PeriodType.available,
    },
  });
  return { owner, car };
}

export async function createRenter(prisma: PrismaService) {
  return prisma.user.create({
    data: {
      email: `renter-${uniq()}@example.test`,
      hashed: 'x',
      phone: '+490000002',
    },
  });
}

export function insertBooking(
  prisma: PrismaService,
  data: {
    carId: string;
    renterId: string;
    startAt: Date;
    endAt: Date;
    bookingStatus?: BookingStatus;
    paymentDueAt?: Date;
  },
) {
  return prisma.booking.create({
    data: {
      currency: 'eur',
      pricePerDayCents: 5000,
      totalPriceCents: 10000,
      depositAmountCents: 0,
      totalPrice: '100.00',
      depositAmount: '0',
      cancellationPolicy: CancellationPolicy.MODERATE,
      bookingStatus: BookingStatus.PENDING,
      ...data,
    },
  });
}

export async function insertPayment(
  prisma: PrismaService,
  data: { bookingId: string; stripePaymentIntentId: string },
) {
  return prisma.payment.create({
    data: {
      amountTotal: 10000,
      platformFeeAmount: 2500,
      ownerAmount: 7500,
      currency: 'eur',
      ...data,
    },
  });
}
