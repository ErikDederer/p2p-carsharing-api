import { z } from 'zod';

export const updateUserSchema = z
  .object({
    firstName: z
      .string()
      .min(2, { message: 'First name must be at least 2 characters long' })
      .optional(),

    lastName: z
      .string()
      .min(2, { message: 'Last name must be at least 2 characters long' })
      .optional(),

    phone: z
      .string()
      .regex(/^\+?[1-9]\d{9,14}$/, {
        message:
          'Phone number must start with an optional "+" and contain at least 10 digits',
      })
      .optional(),
  })
  .strict();

export type UpdateUserProfileData = z.infer<typeof updateUserSchema>;
