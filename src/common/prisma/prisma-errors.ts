// PostgreSQL SQLSTATE for an exclusion-constraint violation.
const EXCLUSION_VIOLATION = '23P01';

// With the pg driver adapter, the database error can arrive wrapped in a
// few different shapes (PrismaClientKnownRequestError with meta, or a
// DriverAdapterError with `cause`). Walk the chain instead of depending on
// one of them.
export function isExclusionViolation(
  err: unknown,
  constraint?: string,
): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  let matchedCode = false;
  let text = '';

  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ['code', 'originalCode']) {
      if (record[key] === EXCLUSION_VIOLATION) matchedCode = true;
    }
    if (typeof record.message === 'string') text += ` ${record.message}`;
    if (record.meta && typeof record.meta === 'object') {
      text += ` ${JSON.stringify(record.meta)}`;
      const meta = record.meta as Record<string, unknown>;
      if (meta.code === EXCLUSION_VIOLATION) matchedCode = true;
      if (meta.driverAdapterError) {
        current = meta.driverAdapterError;
        continue;
      }
    }
    current = record.cause;
  }

  if (constraint && text.includes(constraint)) return true;
  return matchedCode;
}

// Deadlock / serialization failure: PostgreSQL aborted the statement only
// because of a concurrent transaction — the same statement can simply be
// retried. Seen rarely when two confirmations hit the exclusion constraint
// at the same instant.
const TRANSIENT_CODES = new Set(['40P01', '40001']);

export function isTransientDbError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ['code', 'originalCode']) {
      if (TRANSIENT_CODES.has(record[key] as string)) return true;
    }
    const message = typeof record.message === 'string' ? record.message : '';
    if (/deadlock detected|could not serialize access/i.test(message)) {
      return true;
    }
    const meta = record.meta as Record<string, unknown> | undefined;
    current = meta?.driverAdapterError ?? record.cause;
  }
  return false;
}
