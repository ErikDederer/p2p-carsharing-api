import { createZodDto } from 'nestjs-zod';
import z from 'zod';

function hasAllCharTypes(password: string): boolean {
  return (
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^a-zA-Z0-9]/.test(password)
  );
}

const bsiPasswordSchema = z
  .string()
  .trim()
  .min(12, 'Password must be at least 12 characters long')
  .refine(hasAllCharTypes, {
    message:
      'Password must contain uppercase letter, lowercase letter, digit and special character',
  })
  .meta({ example: 'P@ssw0rd!123' });

export const RegisterSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .meta({ example: 'max.mustermann@example.com' }),
    password: bsiPasswordSchema,
  })
  .strict();

export const LoginSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .meta({ example: 'max.mustermann@example.com' }),
    password: z.string().trim().min(1).meta({ example: 'P@ssw0rd!123' }),
  })
  .strict();

export const RefreshTokenSchema = z
  .object({
    refreshToken: z.string().min(1),
  })
  .strict();

export const ForgotPasswordSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .meta({ example: 'max.mustermann@example.com' }),
  })
  .strict();

export const ResetPasswordSchema = z
  .object({
    token: z.string().min(20).max(200),
    password: bsiPasswordSchema,
  })
  .strict();

export const VerifyEmailSchema = z
  .object({
    token: z.string().min(20).max(200),
  })
  .strict();

export class RegisterDto extends createZodDto(RegisterSchema) {}
export class ForgotPasswordDto extends createZodDto(ForgotPasswordSchema) {}
export class ResetPasswordDto extends createZodDto(ResetPasswordSchema) {}
export class VerifyEmailDto extends createZodDto(VerifyEmailSchema) {}
export class LoginDto extends createZodDto(LoginSchema) {}
export class RefreshTokenDto extends createZodDto(RefreshTokenSchema) {}
