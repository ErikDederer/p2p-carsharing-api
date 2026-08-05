import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { PeriodType } from '@prisma/client';

const CreateSlotSchema = z
  .object({
    dateFrom: z.string().refine((date) => !isNaN(Date.parse(date)), {
      message: 'dateFrom must be a valid date string',
    }),
    dateTo: z.string().refine((date) => !isNaN(Date.parse(date)), {
      message: 'dateTo must be a valid date string',
    }),
    type: z.nativeEnum(PeriodType),
  })
  .strict();

export class CreateSlotDto extends createZodDto(CreateSlotSchema) {}
