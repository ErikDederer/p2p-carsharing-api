import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const CaptureDepositSchema = z
  .object({
    // Minor currency units (cents) — never a Float.
    amount: z.coerce.number().int().positive(),
  })
  .strict();

export class CaptureDepositDto extends createZodDto(CaptureDepositSchema) {}
