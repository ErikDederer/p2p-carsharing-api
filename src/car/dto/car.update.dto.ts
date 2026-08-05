import { createZodDto } from 'nestjs-zod';
import z from 'zod';

export const UpdateCarSchema = z
  .object({
    brand: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    year: z.coerce.number().min(1900).max(new Date().getFullYear()).optional(),
    fuelType: z.enum(['petrol', 'diesel', 'electric', 'hybrid']).optional(),
    transmission: z.enum(['manual', 'automatic']).optional(),
    seats: z.coerce.number().int().min(1).max(9).optional(),
    description: z.string().optional(),
    pricePerDay: z.coerce.number().positive().optional(),
    deposit: z.coerce.number().nonnegative().optional(),
    lat: z.coerce.number().optional(),
    lng: z.coerce.number().optional(),
    address: z.string().min(1).optional(),
    carStatus: z.enum(['active', 'inactive']).optional(),
  })
  .strict();

export class UpdateCarDto extends createZodDto(UpdateCarSchema) {}
