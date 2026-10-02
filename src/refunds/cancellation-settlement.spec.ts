import fc from 'fast-check';
import { BookingActor, CancellationPolicy } from '@prisma/client';
import { settleCancellation } from './cancellation-settlement';

const HOUR = 60 * 60 * 1000;
const startAt = new Date('2026-09-10T12:00:00Z');
const base = {
  policy: CancellationPolicy.STRICT,
  startAt,
  amountTotal: 20000,
  ownerShareBps: 5000,
};

describe('settleCancellation', () => {
  it('owner cancelling never penalises the renter — full refund, no fee', () => {
    // even 1h before start under STRICT (which would refund 0 for a renter)
    expect(
      settleCancellation({
        ...base,
        initiator: BookingActor.OWNER,
        now: new Date(startAt.getTime() - HOUR),
      }),
    ).toEqual({
      refundAmount: 20000,
      forfeitedAmount: 0,
      ownerShare: 0,
      platformShare: 0,
    });
  });

  it.each([BookingActor.ADMIN, BookingActor.SYSTEM])(
    '%s cancelling refunds in full',
    (initiator) => {
      expect(
        settleCancellation({
          ...base,
          initiator,
          now: new Date(startAt.getTime() - HOUR),
        }).refundAmount,
      ).toBe(20000);
    },
  );

  it('renter cancelling late under STRICT forfeits and splits the fee', () => {
    expect(
      settleCancellation({
        ...base,
        initiator: BookingActor.RENTER,
        now: new Date(startAt.getTime() - HOUR),
      }),
    ).toEqual({
      refundAmount: 0,
      forfeitedAmount: 20000,
      ownerShare: 10000,
      platformShare: 10000,
    });
  });

  it('renter cancelling early gets everything back', () => {
    expect(
      settleCancellation({
        ...base,
        initiator: BookingActor.RENTER,
        now: new Date(startAt.getTime() - 8 * 24 * HOUR),
      }).refundAmount,
    ).toBe(20000);
  });

  it('always accounts for every cent', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: -100, max: 400 }),
        fc.integer({ min: 0, max: 10000 }),
        fc.constantFrom(...Object.values(BookingActor)),
        fc.constantFrom(...Object.values(CancellationPolicy)),
        (amountTotal, hoursBefore, ownerShareBps, initiator, policy) => {
          const s = settleCancellation({
            initiator,
            policy,
            startAt,
            now: new Date(startAt.getTime() - hoursBefore * HOUR),
            amountTotal,
            ownerShareBps,
          });
          return (
            [s.refundAmount, s.ownerShare, s.platformShare].every(
              (n) => Number.isInteger(n) && n >= 0,
            ) &&
            s.refundAmount + s.ownerShare + s.platformShare === amountTotal &&
            s.forfeitedAmount === s.ownerShare + s.platformShare
          );
        },
      ),
    );
  });
});
