import { BookingStatus, PeriodType, Prisma } from '@prisma/client';
import { CarSearchDto } from './car.search.dto';

export function buildCarSearchWhere(
  dto: CarSearchDto,
  nearbyIds: string[] | undefined,
): Prisma.CarWhereInput {
  const { fuel_type, transmission, price_max, date_from, date_to } = dto;

  // Initialize base query with active status and optional geo-location filtering
  const where: Prisma.CarWhereInput = {
    carStatus: 'active',
    ...(nearbyIds && { id: { in: nearbyIds } }),
    ...(fuel_type && {
      fuelType: {
        in: Array.isArray(fuel_type) ? fuel_type : [fuel_type],
      },
    }),
    ...(transmission && { transmission }),
    ...(price_max && { pricePerDay: { lte: price_max } }),
  };

  // If the user specifies dates, apply full overlay availability logic
  if (date_from && date_to) {
    const searchStart = new Date(date_from);
    const searchEnd = new Date(date_to);

    where.AND = [
      // 1. Availability Slot Check: The car MUST HAVE at least one active 'available' slot
      // that completely encloses the requested date range.
      {
        slots: {
          some: {
            periodType: PeriodType.available, // matches lowercase enum from Prisma
            dateFrom: { lte: searchStart },
            dateTo: { gte: searchEnd },
          },
        },
      },

      // 2. Maintenance Block Check: The car MUST NOT HAVE any 'blocked' slots
      // overlapping with the requested date range.
      {
        slots: {
          none: {
            periodType: PeriodType.blocked,
            dateFrom: { lt: searchEnd },
            dateTo: { gt: searchStart },
          },
        },
      },

      // 3. Active Bookings Check: The car MUST NOT HAVE any booking that holds
      // the car (CONFIRMED / IN_PROGRESS) overlapping the requested range.
      {
        bookings: {
          none: {
            bookingStatus: {
              in: [BookingStatus.CONFIRMED, BookingStatus.IN_PROGRESS],
            },
            startAt: { lt: searchEnd },
            endAt: { gt: searchStart },
          },
        },
      },
    ];
  }

  return where;
}
