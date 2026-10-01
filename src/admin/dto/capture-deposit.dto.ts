import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const CaptureDepositSchema = z
  .object({
    // Minor currency units (cents) — never a Float.
    amount: z.coerce.number().int().positive(),
    // Basis of the claim (damage report, photos reference, ...) — stored
    // in the deposit's audit trail.
    reason: z.string().trim().min(5).max(500),
  })
  .strict();

export class CaptureDepositDto extends createZodDto(CaptureDepositSchema) {}
