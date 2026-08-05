import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const CheckoutSchema = z
  .object({
    bookingId: z.string().uuid(),
  })
  .strict();

export class CheckoutDto extends createZodDto(CheckoutSchema) {}
