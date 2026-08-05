import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import * as zod from 'zod';

@Injectable() // Added Injectable decorator to allow dependency injection if needed
export class ZodValidationPipe implements PipeTransform {
  constructor(private schema: zod.ZodSchema) {}

  transform(value: unknown) {
    const result = this.schema.safeParse(value);

    if (!result.success) {
      // Formating errors to be more user-friendly and consistent with typical API error responses
      const formattedErrors = result.error.issues.map((issue) => ({
        field: issue.path.join('.'), // Працює навіть для вкладених об'єктів
        message: issue.message,
      }));

      // Logging the validation errors for debugging purposes
      console.log('Validation failed:', formattedErrors);

      // Returning a structured error response with a 400 status code
      throw new BadRequestException({
        statusCode: 400,
        message: 'Validation failed',
        errors: formattedErrors,
      });
    }

    // Returning the validated and cleaned data
    return result.data;
  }
}
