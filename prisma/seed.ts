// Demo data for presentations / manual testing on dev.
//
//   SEED_DEMO_PASSWORD=... npx prisma db seed
//
// Idempotent: every record has a fixed id or a unique key and is upserted,
// so the script can be re-run at any time (it refreshes the demo accounts'
// password and the cars' details, and never deletes bookings or payments).
// The password comes from the environment only — never commit one.
import { hash } from 'bcryptjs';
import * as dotenv from 'dotenv';
import {
  BookingStatus,
  CancellationPolicy,
  FuelType,
  PeriodType,
  Transmission,
  UserRole,
} from '@prisma/client';
import { PrismaService } from './prisma.service';

dotenv.config();

const prisma = new PrismaService();

const DAY = 24 * 60 * 60 * 1000;

// Stripe sandbox Express accounts with an active `transfers` capability,
// so the demo owners' cars can be booked and paid out. Override per env.
const OWNER_STRIPE_ACCOUNTS = {
  max: process.env.SEED_OWNER_MAX_STRIPE_ACCOUNT ?? 'acct_1U1QGMHk35njPk2D',
  laura: process.env.SEED_OWNER_LAURA_STRIPE_ACCOUNT ?? 'acct_1U1DIdHZIf5kLDxw',
};

const photo = (id: string) =>
  `https://images.unsplash.com/photo-${id}?w=1200&q=80&auto=format&fit=crop`;

type DemoUser = {
  key: 'max' | 'laura' | 'anna' | 'admin';
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  role: UserRole;
};

const USERS: DemoUser[] = [
  {
    key: 'max',
    email: 'max@example.com',
    firstName: 'Max',
    lastName: 'Mustermann',
    phone: '+49 151 00000001',
    role: UserRole.user,
  },
  {
    key: 'laura',
    email: 'laura@example.com',
    firstName: 'Laura',
    lastName: 'Becker',
    phone: '+49 151 00000002',
    role: UserRole.user,
  },
  {
    key: 'anna',
    email: 'anna@example.com',
    firstName: 'Anna',
    lastName: 'Schmidt',
    phone: '+49 151 00000003',
    role: UserRole.user,
  },
  {
    key: 'admin',
    email: 'admin@example.com',
    firstName: 'Admin',
    lastName: 'P2P',
    phone: '+49 151 00000009',
    role: UserRole.admin,
  },
];

type DemoCar = {
  id: string;
  owner: 'max' | 'laura';
  brand: string;
  model: string;
  year: number;
  fuelType: FuelType;
  transmission: Transmission;
  seats: number;
  pricePerDay: string;
  deposit: string;
  address: string;
  lat: number;
  lng: number;
  cancellationPolicy: CancellationPolicy;
  description: string;
  photo: string;
};

const CARS: DemoCar[] = [
  {
    id: '019a0000-0000-7000-8000-000000000001',
    owner: 'max',
    brand: 'Volkswagen',
    model: 'Polo',
    year: 2019,
    fuelType: FuelType.petrol,
    transmission: Transmission.manual,
    seats: 5,
    pricePerDay: '39.00',
    deposit: '150.00',
    address: 'Alexanderplatz 1, 10178 Berlin',
    lat: 52.5219,
    lng: 13.4132,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description:
      'Sparsamer Stadtflitzer — ideal für Berlin. Parkt überall, verbraucht wenig.',
    photo: photo('1541899481282-d53bffe3c35d'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000002',
    owner: 'max',
    brand: 'Tesla',
    model: 'Model 3',
    year: 2022,
    fuelType: FuelType.electric,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '95.00',
    deposit: '500.00',
    address: 'Potsdamer Platz 1, 10785 Berlin',
    lat: 52.5096,
    lng: 13.3759,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description:
      'Long Range, Autopilot, über 500 km Reichweite. Supercharger-Zugang inklusive.',
    photo: photo('1560958089-b8a1929cea89'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000003',
    owner: 'max',
    brand: 'BMW',
    model: '4er Coupé',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 4,
    pricePerDay: '89.00',
    deposit: '400.00',
    address: 'Kurfürstendamm 21, 10719 Berlin',
    lat: 52.5034,
    lng: 13.3324,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Sportliches Coupé in Portimao-Blau. Perfekt fürs Wochenende.',
    photo: photo('1502877338535-766e1452684a'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000004',
    owner: 'max',
    brand: 'Ford',
    model: 'Expedition',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 7,
    pricePerDay: '119.00',
    deposit: '500.00',
    address: 'Augustusplatz 1, 04109 Leipzig',
    lat: 51.3397,
    lng: 12.3807,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description:
      'Großer SUV mit 7 Sitzen — für Familienurlaub und viel Gepäck.',
    photo: photo('1533473359331-0135ef1b58bf'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000005',
    owner: 'max',
    brand: 'Ford',
    model: 'Mustang GT',
    year: 2019,
    fuelType: FuelType.petrol,
    transmission: Transmission.manual,
    seats: 4,
    pricePerDay: '129.00',
    deposit: '600.00',
    address: 'Domkloster 4, 50667 Köln',
    lat: 50.9413,
    lng: 6.9583,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'V8, Schaltgetriebe, echter Muscle-Car-Sound.',
    photo: photo('1494976388531-d1058494cdd8'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000006',
    owner: 'laura',
    brand: 'Audi',
    model: 'A6 Avant',
    year: 2021,
    fuelType: FuelType.diesel,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '109.00',
    deposit: '450.00',
    address: 'Königstraße 1, 70173 Stuttgart',
    lat: 48.7784,
    lng: 9.18,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Komfortabler Kombi mit quattro — ideal für lange Strecken.',
    photo: photo('1606664515524-ed2f786a0bd6'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000007',
    owner: 'laura',
    brand: 'BMW',
    model: 'M5',
    year: 2021,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '169.00',
    deposit: '800.00',
    address: 'Jungfernstieg 1, 20354 Hamburg',
    lat: 53.5532,
    lng: 9.9927,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: '625 PS Business-Limousine. Nur für erfahrene Fahrer.',
    photo: photo('1555215695-3004980ad54e'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000008',
    owner: 'laura',
    brand: 'Mercedes-AMG',
    model: 'GT',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 2,
    pricePerDay: '199.00',
    deposit: '1000.00',
    address: 'Königsallee 1, 40212 Düsseldorf',
    lat: 51.2254,
    lng: 6.7802,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Zweisitzer-Sportwagen für besondere Anlässe.',
    photo: photo('1618843479313-40f8afb4b4d8'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000009',
    owner: 'laura',
    brand: 'Porsche',
    model: 'Panamera',
    year: 2021,
    fuelType: FuelType.hybrid,
    transmission: Transmission.automatic,
    seats: 4,
    pricePerDay: '229.00',
    deposit: '1000.00',
    address: 'Marienplatz 1, 80331 München',
    lat: 48.1374,
    lng: 11.5755,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description:
      'E-Hybrid: elektrisch durch die Stadt, sportlich auf der Autobahn.',
    photo: photo('1503376780353-7e6692767b70'),
  },
];

// One open request so the owner's "incoming" list isn't empty on stage.
const DEMO_REQUEST_ID = '019a0000-0000-7000-8000-0000000000a1';

async function main() {
  const password = process.env.SEED_DEMO_PASSWORD;
  if (!password || password.length < 8) {
    throw new Error(
      'Set SEED_DEMO_PASSWORD (min. 8 characters) — the demo accounts use it.',
    );
  }
  const hashed = await hash(password, 10);

  const userIds: Record<string, string> = {};
  for (const u of USERS) {
    const data = {
      firstName: u.firstName,
      lastName: u.lastName,
      phone: u.phone,
      role: u.role,
      hashed,
      isVerified: true,
      isBlocked: false,
      deletedAt: null,
    };
    const user = await prisma.user.upsert({
      where: { email: u.email },
      update: data,
      create: { email: u.email, ...data },
    });
    userIds[u.key] = user.id;
  }

  for (const [key, stripeAccountId] of Object.entries(OWNER_STRIPE_ACCOUNTS)) {
    const status = {
      stripeAccountId,
      chargesEnabled: true,
      payoutsEnabled: true,
      transfersActive: true,
      requirementsDue: [],
    };
    await prisma.stripeAccount.upsert({
      where: { userId: userIds[key] },
      update: status,
      create: { userId: userIds[key], ...status },
    });
  }

  const now = Date.now();
  for (const car of CARS) {
    const { id, owner, photo: photoUrl, ...fields } = car;
    const data = {
      ...fields,
      ownerId: userIds[owner],
      carStatus: 'active' as const,
      deletedAt: null,
    };
    await prisma.car.upsert({
      where: { id },
      update: data,
      create: { id, ...data },
    });

    await prisma.carPhoto.deleteMany({ where: { carId: id } });
    await prisma.carPhoto.create({
      data: { carId: id, carPhotoUrl: photoUrl, sortOrder: 0 },
    });

    // Bookable from yesterday for a year — refreshed on every run.
    await prisma.slot.deleteMany({
      where: { carId: id, periodType: PeriodType.available },
    });
    await prisma.slot.create({
      data: {
        carId: id,
        dateFrom: new Date(now - DAY),
        dateTo: new Date(now + 365 * DAY),
        periodType: PeriodType.available,
      },
    });
  }

  const porsche = CARS[CARS.length - 1];
  const existingRequest = await prisma.booking.findUnique({
    where: { id: DEMO_REQUEST_ID },
  });
  if (!existingRequest) {
    const startAt = new Date(now + 14 * DAY);
    const endAt = new Date(now + 16 * DAY);
    await prisma.booking.create({
      data: {
        id: DEMO_REQUEST_ID,
        carId: porsche.id,
        renterId: userIds.anna,
        startAt,
        endAt,
        currency: 'eur',
        pricePerDayCents: 22900,
        totalPriceCents: 45800,
        depositAmountCents: 100000,
        totalPrice: '458.00',
        depositAmount: '1000.00',
        cancellationPolicy: porsche.cancellationPolicy,
        bookingStatus: BookingStatus.PENDING,
      },
    });
  }

  console.log(
    `Demo data ready: ${USERS.map((u) => u.email).join(', ')} — ${CARS.length} cars, 1 open request`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
