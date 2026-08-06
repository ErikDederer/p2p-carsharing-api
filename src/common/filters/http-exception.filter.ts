import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Injectable,
} from '@nestjs/common';
import { Response } from 'express';
import { PinoLogger } from 'nestjs-pino';

@Injectable()
@Catch(HttpException)
export class HttpExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: PinoLogger) {
    this.logger.setContext(HttpExceptionFilter.name);
  }

  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const status = exception.getStatus();
    const exceptionResponse = exception.getResponse() as
      | string
      | { message: string | string[]; error?: string; code?: string };

    if (status >= 500) {
      this.logger.error({ err: exception }, exception.message);
    } else {
      this.logger.warn(`${status} ${exception.message}`);
    }

    // `code` is a machine-readable tag a service can optionally attach by
    // throwing e.g. `new BadRequestException({ code: 'BOOKING_ALREADY_PAID',
    // message: '...' })`. Only forwarded when present, so exceptions thrown
    // the old way (a plain string) produce the exact same body as before.
    const code =
      typeof exceptionResponse === 'string'
        ? undefined
        : exceptionResponse.code;

    response.status(status).json({
      statusCode: status,
      message:
        typeof exceptionResponse === 'string'
          ? exceptionResponse
          : exceptionResponse.message,
      error:
        typeof exceptionResponse === 'string'
          ? exception.message
          : exceptionResponse.error,
      ...(code ? { code } : {}),
    });
  }
}
