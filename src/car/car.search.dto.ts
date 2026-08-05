import { createZodDto } from 'nestjs-zod';
import z from 'zod';

const fuelTypeEnum = z.enum(['petrol', 'diesel', 'electric', 'hybrid']);

export const CarSearchSchema = z.object({
  lat: z.coerce.number().optional(),
  lng: z.coerce.number().optional(),
  radius: z.coerce.number().positive().optional().default(50),
  date_from: z.iso.date().optional(),
  date_to: z.iso.date().optional(),
  fuel_type: z.union([fuelTypeEnum, z.array(fuelTypeEnum)]).optional(),
  transmission: z.enum(['manual', 'automatic']).optional(),
  price_max: z.coerce.number().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

export class CarSearchDto extends createZodDto(CarSearchSchema) {}
