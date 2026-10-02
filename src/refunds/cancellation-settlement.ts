import { BookingActor, CancellationPolicy } from '@prisma/client';
import { calculateRefundAmount } from 'src/payments/cancellation-policy';
import { splitByBps } from 'src/payments/fee-calculator';

export interface CancellationSettlement {
  refundAmount: number;
  forfeitedAmount: number;
  ownerShare: number;
  platformShare: number;
}

// Who cancels decides which rules apply:
//  - RENTER: the cancellation policy snapshotted on the booking; the
//    forfeited part is split owner/platform (CANCELLATION_FEE_OWNER_SHARE_BPS).
//  - OWNER / ADMIN / SYSTEM: the renter is never penalised — full refund.
//    (Penalising the owner is a product decision; not automated.)
// Pure function: all amounts integer cents, refund + owner + platform ==
// amountTotal always.
export function settleCancellation(input: {
  initiator: BookingActor;
  policy: CancellationPolicy;
  now: Date;
  startAt: Date;
  amountTotal: number;
  ownerShareBps: number;
}): CancellationSettlement {
  const refundAmount =
    input.initiator === BookingActor.RENTER
      ? calculateRefundAmount(
          input.policy,
          input.now,
          input.startAt,
          input.amountTotal,
        )
      : input.amountTotal;
  const forfeitedAmount = input.amountTotal - refundAmount;
  if (forfeitedAmount === 0) {
    return { refundAmount, forfeitedAmount, ownerShare: 0, platformShare: 0 };
  }
  const split = splitByBps(forfeitedAmount, input.ownerShareBps);
  return {
    refundAmount,
    forfeitedAmount,
    ownerShare: split.first,
    platformShare: split.second,
  };
}
