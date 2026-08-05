import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const CreateBookingSchema = z
  .object({
    carId: z.string().uuid(),
    startAt: z.string().datetime(),
    endAt: z.string().datetime(),
    note: z.string().optional(),
  })
  .strict();

export class CreateBookingDto extends createZodDto(CreateBookingSchema) {}
