// Machine-readable error codes a service can attach to an HttpException by
// throwing e.g. `new BadRequestException({ code: ERROR_CODES.BOOKING_ALREADY_PAID,
// message: '...' })`. `HttpExceptionFilter` forwards `code` when present.
// Keep this list to codes a client actually branches on — everything else
// stays a plain message.
export const ERROR_CODES = {
  BOOKING_NOT_CONFIRMED: 'BOOKING_NOT_CONFIRMED',
  BOOKING_ALREADY_PAID: 'BOOKING_ALREADY_PAID',
  PAYMENT_STILL_PROCESSING: 'PAYMENT_STILL_PROCESSING',
  DEPOSIT_ALREADY_RESOLVED: 'DEPOSIT_ALREADY_RESOLVED',
  CONNECT_ONBOARDING_INCOMPLETE: 'CONNECT_ONBOARDING_INCOMPLETE',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  REFRESH_TOKEN_REUSED: 'REFRESH_TOKEN_REUSED',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
