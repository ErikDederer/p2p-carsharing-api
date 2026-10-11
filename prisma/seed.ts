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
  // --- Braunschweig region (geo-search demo) and more cities ---
  {
    id: '019a0000-0000-7000-8000-000000000010',
    owner: 'max',
    brand: 'Volkswagen',
    model: 'Käfer',
    year: 1972,
    fuelType: FuelType.petrol,
    transmission: Transmission.manual,
    seats: 4,
    pricePerDay: '59.00',
    deposit: '300.00',
    address: 'Stadtbrücke 1, 38440 Wolfsburg (Autostadt)',
    lat: 52.4314,
    lng: 10.7953,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Original-Käfer aus Wolfsburg — Kult-Ausfahrt mit Charme.',
    photo: photo('1489824904134-891ab64532f1'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000011',
    owner: 'laura',
    brand: 'Audi',
    model: 'Q5',
    year: 2021,
    fuelType: FuelType.diesel,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '89.00',
    deposit: '400.00',
    address: 'Porschestraße 50, 38440 Wolfsburg',
    lat: 52.4227,
    lng: 10.7865,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'SUV mit quattro — komfortabel auf Autobahn und im Harz.',
    photo: photo('1517524008697-84bbe3c3fd98'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000012',
    owner: 'max',
    brand: 'Toyota',
    model: 'Corolla Hybrid',
    year: 2022,
    fuelType: FuelType.hybrid,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '45.00',
    deposit: '200.00',
    address: 'Burgplatz 1, 38100 Braunschweig',
    lat: 52.2636,
    lng: 10.5235,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description: 'Sparsamer Hybrid — ideal für Pendler und Stadtfahrten.',
    photo: photo('1638618164682-12b986ec2a75'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000013',
    owner: 'laura',
    brand: 'Fiat',
    model: '500',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.manual,
    seats: 4,
    pricePerDay: '32.00',
    deposit: '150.00',
    address: 'Platz am Ritterbrunnen 1, 38100 Braunschweig',
    lat: 52.2634,
    lng: 10.5277,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description: 'Kleiner Stadtflitzer mit Retro-Charme.',
    photo: photo('1549317661-bd32c8ce0db2'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000014',
    owner: 'max',
    brand: 'Volvo',
    model: 'XC60',
    year: 2021,
    fuelType: FuelType.hybrid,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '99.00',
    deposit: '450.00',
    address: 'Universitätsplatz 2, 38106 Braunschweig',
    lat: 52.2733,
    lng: 10.5299,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Plug-in-Hybrid mit viel Platz und hoher Sicherheit.',
    photo: photo('1629897048514-3dd7414fe72a'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000015',
    owner: 'laura',
    brand: 'Toyota',
    model: 'RAV4 Hybrid',
    year: 2022,
    fuelType: FuelType.hybrid,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '79.00',
    deposit: '350.00',
    address: 'Joachim-Campe-Straße 6, 38226 Salzgitter',
    lat: 52.1544,
    lng: 10.3285,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description: 'Allrad-Hybrid — für Familienausflüge und Einkäufe.',
    photo: photo('1617469767053-d3b523a0b982'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000016',
    owner: 'max',
    brand: 'Hyundai',
    model: 'Accent',
    year: 2019,
    fuelType: FuelType.petrol,
    transmission: Transmission.manual,
    seats: 5,
    pricePerDay: '35.00',
    deposit: '150.00',
    address: 'Marktplatz 1, 38259 Salzgitter-Bad',
    lat: 52.048,
    lng: 10.374,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description: 'Zuverlässige Limousine zum kleinen Preis.',
    photo: photo('1619767886558-efdc259cde1a'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000017',
    owner: 'laura',
    brand: 'Honda',
    model: 'CR-V',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '69.00',
    deposit: '300.00',
    address: 'Schloßplatz 13, 38300 Wolfenbüttel',
    lat: 52.1622,
    lng: 10.5345,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Geräumiger SUV mit großem Kofferraum.',
    photo: photo('1519641471654-76ce0107ad1b'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000018',
    owner: 'max',
    brand: 'Toyota',
    model: 'Camry Hybrid',
    year: 2021,
    fuelType: FuelType.hybrid,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '55.00',
    deposit: '250.00',
    address: 'Marktplatz 1, 31224 Peine',
    lat: 52.3196,
    lng: 10.2335,
    cancellationPolicy: CancellationPolicy.FLEXIBLE,
    description: 'Ruhige, sparsame Reiselimousine.',
    photo: photo('1621007947382-bb3c3994e3fb'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000019',
    owner: 'laura',
    brand: 'BMW',
    model: '3er',
    year: 2019,
    fuelType: FuelType.diesel,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '65.00',
    deposit: '300.00',
    address: 'Marktplatz 1, 38518 Gifhorn',
    lat: 52.4789,
    lng: 10.5465,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Sportliche Limousine, inklusive Dachbox für den Urlaub.',
    photo: photo('1626072778346-0ab6604d39c4'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000020',
    owner: 'max',
    brand: 'BMW',
    model: '520d',
    year: 2020,
    fuelType: FuelType.diesel,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '85.00',
    deposit: '400.00',
    address: 'Kröpcke 1, 30159 Hannover',
    lat: 52.3745,
    lng: 9.7386,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Business-Limousine mit niedrigem Verbrauch.',
    photo: photo('1546614042-7df3c24c9e5d'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000021',
    owner: 'laura',
    brand: 'Audi',
    model: 'A7 Sportback',
    year: 2022,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '139.00',
    deposit: '700.00',
    address: 'Arthur-Menge-Ufer 3, 30169 Hannover',
    lat: 52.36,
    lng: 9.74,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Elegantes Sportback-Coupé mit viel Komfort.',
    photo: photo('1616422285623-13ff0162193c'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000022',
    owner: 'max',
    brand: 'Tesla',
    model: 'Model S',
    year: 2021,
    fuelType: FuelType.electric,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '119.00',
    deposit: '600.00',
    address: 'Am Sandtorkai 1, 20457 Hamburg',
    lat: 53.5413,
    lng: 9.9853,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Elektro-Limousine mit über 600 km Reichweite.',
    photo: photo('1536700503339-1e4b06520771'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000023',
    owner: 'laura',
    brand: 'BMW',
    model: 'M2',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.manual,
    seats: 4,
    pricePerDay: '129.00',
    deposit: '700.00',
    address: 'Neumarkt 1, 01067 Dresden',
    lat: 51.0519,
    lng: 13.7416,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Kompaktes Sportcoupé mit Schaltgetriebe.',
    photo: photo('1541443131876-44b03de101c5'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000024',
    owner: 'max',
    brand: 'Mercedes-Benz',
    model: 'G 500',
    year: 2019,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '249.00',
    deposit: '1500.00',
    address: 'Leopoldstraße 50, 80802 München',
    lat: 48.159,
    lng: 11.585,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Die Legende — Geländewagen mit Stil.',
    photo: photo('1520031441872-265e4ff70366'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000025',
    owner: 'laura',
    brand: 'Land Rover',
    model: 'Range Rover Sport',
    year: 2021,
    fuelType: FuelType.diesel,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '179.00',
    deposit: '1000.00',
    address: 'Römerberg 1, 60311 Frankfurt am Main',
    lat: 50.1106,
    lng: 8.6821,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Luxus-SUV für lange Strecken.',
    photo: photo('1563720223185-11003d516935'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000026',
    owner: 'max',
    brand: 'Jaguar',
    model: 'F-Type',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 2,
    pricePerDay: '159.00',
    deposit: '800.00',
    address: 'Speditionstraße 1, 40221 Düsseldorf',
    lat: 51.2136,
    lng: 6.7522,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Britischer Sportwagen mit sattem Sound.',
    photo: photo('1507136566006-cfc505b114fc'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000027',
    owner: 'laura',
    brand: 'Porsche',
    model: '911 Carrera',
    year: 2021,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 4,
    pricePerDay: '269.00',
    deposit: '1500.00',
    address: 'Porscheplatz 1, 70435 Stuttgart',
    lat: 48.834,
    lng: 9.1527,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Der Klassiker aus Zuffenhausen.',
    photo: photo('1580274455191-1c62238fa333'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000028',
    owner: 'max',
    brand: 'Mercedes-Benz',
    model: 'GLC Coupé',
    year: 2022,
    fuelType: FuelType.hybrid,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '119.00',
    deposit: '600.00',
    address: 'Agrippinawerft 1, 50678 Köln',
    lat: 50.9279,
    lng: 6.9645,
    cancellationPolicy: CancellationPolicy.MODERATE,
    description: 'Sportlicher SUV mit Plug-in-Hybrid.',
    photo: photo('1590362891991-f776e747a588'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000029',
    owner: 'laura',
    brand: 'BMW',
    model: '740d',
    year: 2021,
    fuelType: FuelType.diesel,
    transmission: Transmission.automatic,
    seats: 5,
    pricePerDay: '189.00',
    deposit: '1000.00',
    address: 'Unter den Linden 1, 10117 Berlin',
    lat: 52.517,
    lng: 13.3889,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Oberklasse-Limousine mit Chauffeur-Komfort.',
    photo: photo('1601362840469-51e4d8d58785'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000030',
    owner: 'max',
    brand: 'Porsche',
    model: '718 Boxster',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 2,
    pricePerDay: '179.00',
    deposit: '1000.00',
    address: 'Am Markt 1, 28195 Bremen',
    lat: 53.0758,
    lng: 8.8072,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'Offener Mittelmotor-Roadster für Sommertage.',
    photo: photo('1632245889029-e406faaa34cd'),
  },
  {
    id: '019a0000-0000-7000-8000-000000000031',
    owner: 'laura',
    brand: 'Lexus',
    model: 'LC 500',
    year: 2020,
    fuelType: FuelType.petrol,
    transmission: Transmission.automatic,
    seats: 4,
    pricePerDay: '199.00',
    deposit: '1200.00',
    address: 'Gohliser Straße 1, 04155 Leipzig',
    lat: 51.36,
    lng: 12.37,
    cancellationPolicy: CancellationPolicy.STRICT,
    description: 'V8-Gran-Turismo mit außergewöhnlichem Design.',
    photo: photo('1577496549804-8b05f1f67338'),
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

  const porsche = CARS.find((c) => c.model === 'Panamera')!;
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
