import { Injectable } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { Car, Prisma } from '@prisma/client';
import { CarCreateInput } from './car.interface';
import { CarSearchDto } from './car.search.dto';
import { buildCarSearchWhere } from './car.search.filter';
import { CarSearchItem, SearchCarsResponse } from './car.types';

@Injectable()
export class CarRepository {
  constructor(private readonly prisma: PrismaService) {}

  findAll(): Promise<Car[]> {
    return this.prisma.car.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  findById(id: string) {
    return this.prisma.car.findUnique({
      where: { id, deletedAt: null },
      include: {
        photos: { orderBy: { sortOrder: 'asc' } },
      },
    });
  }

  async findByOwnerId(ownerId: string) {
    return this.prisma.car.findMany({
      where: { ownerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        photos: { orderBy: { sortOrder: 'asc' }, take: 1 },
      },
    });
  }

  softDelete(id: string) {
    return this.prisma.car.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async findBookedDates(carId: string) {
    const [bookings, slots] = await Promise.all([
      this.prisma.booking.findMany({
        where: {
          carId,
          bookingStatus: {
            in: ['PENDING', 'CONFIRMED', 'IN_PROGRESS'],
          },
        },
        select: {
          startAt: true,
          endAt: true,
          bookingStatus: true,
        },
      }),
      this.prisma.slot.findMany({
        where: { carId },
        select: {
          dateFrom: true,
          dateTo: true,
          periodType: true,
        },
      }),
    ]);

    return { bookings, slots };
  }

  delete(id: string): Promise<Car | null> {
    return this.prisma.car.delete({ where: { id } });
  }

  create(data: CarCreateInput) {
    return this.prisma.car.create({ data });
  }

  update(id: string, data: Prisma.CarUpdateInput) {
    return this.prisma.car.update({ where: { id }, data });
  }

  findPhotoById(photoId: string) {
    return this.prisma.carPhoto.findUnique({ where: { id: photoId } });
  }

  deletePhoto(photoId: string) {
    return this.prisma.carPhoto.delete({ where: { id: photoId } });
  }

  async search(dto: CarSearchDto): Promise<SearchCarsResponse> {
    const { lat, lng, radius, limit, offset } = dto;

    let nearbyIds: string[] | undefined;

    // 1. Geolocation filtering using the Haversine formula
    if (lat !== undefined && lng !== undefined && radius !== undefined) {
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM cars
        WHERE 6371 * acos(
          cos(radians(${lat})) * cos(radians(lat)) *
          cos(radians(lng) - radians(${lng})) +
          sin(radians(${lat})) * sin(radians(lat))
        ) <= ${radius}
      `;
      nearbyIds = rows.map((r) => r.id);
    }

    // 2. Build dynamic 'where' clause that now includes structural Slot and Booking overlay validations
    const where = { ...buildCarSearchWhere(dto, nearbyIds), deletedAt: null };

    // 3. Query records and count total size asynchronously via Promise.all
    const [cars, total] = await Promise.all([
      this.prisma.car.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset ? Number(offset) : undefined, // safely handle offset pagination
        take: limit ? Number(limit) : undefined, // safely handle limit pagination
        include: {
          photos: {
            orderBy: { sortOrder: 'asc' },
            take: 1, // Optimize payload by fetching only the primary/first image
          },
        },
      }),
      this.prisma.car.count({ where }),
    ]);

    // 4. Map DB Prisma models to clean UI-ready CarSearchItem structure
    const result: CarSearchItem[] = cars.map((car) => ({
      id: car.id,
      ownerId: car.ownerId,
      brand: car.brand,
      model: car.model,
      year: car.year,
      fuelType: car.fuelType,
      transmission: car.transmission,
      seats: car.seats,
      description: car.description,
      pricePerDay: car.pricePerDay.toNumber(), // converting Decimal fields to javascript number
      deposit: car.deposit.toNumber(),
      address: car.address,
      lat: car.lat.toNumber(),
      lng: car.lng.toNumber(),
      mainPhoto: car.photos[0]?.carPhotoUrl ?? null, // extract main photo if exists
      averageRating: null, // placeholder for future review module implementation
    }));

    return { cars: result, total };
  }
}
