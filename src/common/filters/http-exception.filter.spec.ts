import { ArgumentsHost, BadRequestException } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;
  let logger: { setContext: jest.Mock; error: jest.Mock; warn: jest.Mock };
  let json: jest.Mock;
  let status: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    logger = { setContext: jest.fn(), error: jest.fn(), warn: jest.fn() };
    filter = new HttpExceptionFilter(logger as unknown as PinoLogger);

    json = jest.fn();
    status = jest.fn().mockReturnValue({ json });
    host = {
      switchToHttp: () => ({ getResponse: () => ({ status }) }),
    } as unknown as ArgumentsHost;
  });

  it('forwards code when the exception body carries one', () => {
    filter.catch(
      new BadRequestException({
        code: 'BOOKING_ALREADY_PAID',
        message: 'This booking has already been paid',
      }),
      host,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: 'This booking has already been paid',
        code: 'BOOKING_ALREADY_PAID',
      }),
    );
  });

  it('omits code entirely for a plain-string exception (no behavior change for old callers)', () => {
    filter.catch(
      new BadRequestException('Only confirmed bookings can be paid for'),
      host,
    );

    const body = json.mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty('code');
    expect(body.message).toBe('Only confirmed bookings can be paid for');
  });

  it('forwards details next to code when present', () => {
    filter.catch(
      new BadRequestException({
        code: 'ACCOUNT_HAS_OBLIGATIONS',
        message: 'x',
        details: { blockers: ['PAYOUT_PENDING'] },
      }),
      host,
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ACCOUNT_HAS_OBLIGATIONS',
        details: { blockers: ['PAYOUT_PENDING'] },
      }),
    );
  });
});
