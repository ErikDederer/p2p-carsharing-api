import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { hash } from 'bcryptjs';
import * as dotenv from 'dotenv';

dotenv.config();

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL!,
});

const prisma = new PrismaClient({ adapter });

async function main() {
  const testUser = await prisma.user.upsert({
    where: { email: 'max.mustermann@lunar.de' },
    update: {},
    create: {
      email: 'max.mustermann@lunar.de',
      hashed: await hash('P@ssw0rd!123', 10),
      firstName: 'Max',
      lastName: 'Mustermann',
    },
  });

  console.log('Test user:', testUser.email);

  const cars = [
    {
      ownerId: testUser.id,
      brand: 'Volkswagen',
      model: 'Golf',
      year: 2021,
      fuelType: 'petrol' as const,
      transmission: 'manual' as const,
      seats: 5,
      pricePerDay: 45,
      deposit: 200,
      address: 'Alexanderplatz 1, Berlin',
      lat: 52.5219,
      lng: 13.4132,
    },
    {
      ownerId: testUser.id,
      brand: 'BMW',
      model: '3 Series',
      year: 2022,
      fuelType: 'diesel' as const,
      transmission: 'automatic' as const,
      seats: 5,
      pricePerDay: 85,
      deposit: 400,
      address: 'Marienplatz 1, München',
      lat: 48.1374,
      lng: 11.5755,
    },
    {
      ownerId: testUser.id,
      brand: 'Tesla',
      model: 'Model 3',
      year: 2023,
      fuelType: 'electric' as const,
      transmission: 'automatic' as const,
      seats: 5,
      pricePerDay: 95,
      deposit: 500,
      address: 'Zeil 1, Frankfurt am Main',
      lat: 50.1155,
      lng: 8.6919,
    },
    {
      ownerId: testUser.id,
      brand: 'Mercedes-Benz',
      model: 'A-Class',
      year: 2021,
      fuelType: 'hybrid' as const,
      transmission: 'automatic' as const,
      seats: 5,
      pricePerDay: 75,
      deposit: 350,
      address: 'Königstraße 1, Stuttgart',
      lat: 48.7784,
      lng: 9.18,
    },
    {
      ownerId: testUser.id,
      brand: 'Audi',
      model: 'A3',
      year: 2020,
      fuelType: 'petrol' as const,
      transmission: 'manual' as const,
      seats: 5,
      pricePerDay: 55,
      deposit: 250,
      address: 'Hauptmarkt 1, Nürnberg',
      lat: 49.4539,
      lng: 11.0776,
    },
  ];

  await prisma.car.deleteMany({ where: { ownerId: testUser.id } });
  await prisma.car.createMany({ data: cars });

  console.log(`Seeded ${cars.length} cars`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
