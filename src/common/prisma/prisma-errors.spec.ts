import { isExclusionViolation, isTransientDbError } from './prisma-errors';

describe('isExclusionViolation', () => {
  it('detects SQLSTATE 23P01 on the error itself', () => {
    expect(isExclusionViolation({ code: '23P01', message: 'x' })).toBe(true);
  });

  it('detects it in a driver adapter cause chain', () => {
    const err = {
      code: 'P2010',
      message: 'Raw query failed',
      meta: { driverAdapterError: { cause: { originalCode: '23P01' } } },
    };
    expect(isExclusionViolation(err)).toBe(true);
  });

  it('detects it by constraint name in the message', () => {
    const err = new Error(
      'conflicting key value violates exclusion constraint "bookings_no_overlap"',
    );
    expect(isExclusionViolation(err, 'bookings_no_overlap')).toBe(true);
  });

  it('ignores unrelated errors', () => {
    expect(isExclusionViolation(new Error('db down'))).toBe(false);
    expect(isExclusionViolation({ code: '23505' })).toBe(false);
    expect(isExclusionViolation(null)).toBe(false);
  });
});

describe('isTransientDbError', () => {
  it.each([
    [{ code: '40P01' }],
    [
      {
        code: 'P2010',
        meta: { driverAdapterError: { cause: { originalCode: '40001' } } },
      },
    ],
    [new Error('deadlock detected')],
  ])('recognises %p as retryable', (err) => {
    expect(isTransientDbError(err)).toBe(true);
  });

  it('does not retry real errors', () => {
    expect(isTransientDbError({ code: '23P01' })).toBe(false);
    expect(isTransientDbError(new Error('db down'))).toBe(false);
  });
});
