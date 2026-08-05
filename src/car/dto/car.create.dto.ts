import { createZodDto } from 'nestjs-zod';
import z from 'zod';

export const CreateCarSchema = z
  .object({
    brand: z.string().min(1).meta({ example: 'Volkswagen' }),
    model: z.string().min(1).meta({ example: 'Golf' }),
    year: z.coerce
      .number()
      .min(1900)
      .max(new Date().getFullYear())
      .meta({ example: 2022 }),
    fuelType: z
      .enum(['petrol', 'diesel', 'electric', 'hybrid'])
      .meta({ example: 'petrol' }),
    transmission: z.enum(['manual', 'automatic']).meta({ example: 'manual' }),
    seats: z.coerce.number().int().min(1).max(9).meta({ example: 5 }),
    description: z
      .string()
      .optional()
      .meta({ example: 'Clean and reliable car' }),
    pricePerDay: z.coerce.number().positive().meta({ example: 55 }),
    deposit: z.coerce.number().nonnegative().meta({ example: 200 }),
    lat: z.coerce.number().meta({ example: 52.5219 }),
    lng: z.coerce.number().meta({ example: 13.4132 }),
    address: z.string().min(1).meta({ example: 'Alexanderplatz 1, Berlin' }),
  })
  .strict();

export class CreateCarDto extends createZodDto(CreateCarSchema) {}
