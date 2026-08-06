import { Injectable } from '@nestjs/common';
import { Prisma, PaymentStatus, TransferStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

export const ALREADY_CLAIMED = Symbol('ALREADY_CLAIMED');

@Injectable()
export class PayoutsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // Payments that are paid, past their dispute window, and still need a
  // payout — including their (possibly absent) TransferRecord so the job
  // can decide whether this is a fresh payout or a retry.
  findDuePayments(now: Date, limit = 100) {
    return this.prisma.payment.findMany({
      where: { status: PaymentStatus.HELD, disputeWindowEndsAt: { lte: now } },
      include: {
        booking: { include: { transferRecord: true, car: true } },
      },
      take: limit,
      orderBy: { disputeWindowEndsAt: 'asc' },
    });
  }

  // Atomic claim for a booking with no TransferRecord yet: the unique
  // constraint on bookingId means at most one concurrent job run wins this
  // insert — the loser gets a unique-violation and treats it as "someone
  // else has it".
  async claimNew(data: {
    bookingId: string;
    amountOwner: number;
    amountPlatform: number;
  }) {
    try {
      return await this.prisma.transferRecord.create({
        data: {
          ...data,
          status: TransferStatus.PROCESSING,
          attempts: 1,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        return ALREADY_CLAIMED;
      }
      throw err;
    }
  }

  // Atomic re-claim of a previously FAILED row: the conditional WHERE
  // (status: FAILED) means only one concurrent run can flip it to
  // PROCESSING — `count === 0` tells the caller someone else got there
  // first (or it's no longer FAILED for some other reason).
  async claimRetry(id: string) {
    const result = await this.prisma.transferRecord.updateMany({
      where: { id, status: TransferStatus.FAILED },
      data: { status: TransferStatus.PROCESSING, attempts: { increment: 1 } },
    });
    return result.count === 1;
  }

  markSucceeded(id: string, stripeTransferId: string) {
    return this.prisma.transferRecord.update({
      where: { id },
      data: {
        status: TransferStatus.SUCCEEDED,
        stripeTransferId,
        executedAt: new Date(),
      },
    });
  }

  markFailed(id: string, attempts: number, maxRetries: number, error: string) {
    return this.prisma.transferRecord.update({
      where: { id },
      data: {
        status:
          attempts >= maxRetries
            ? TransferStatus.DEAD_LETTER
            : TransferStatus.FAILED,
        lastError: error,
      },
    });
  }

  // `booking.car` gives the dashboard a readable label for the row;
  // `booking.payment` carries disputeWindowEndsAt/releasedAt, the release
  // date the payouts UI shows per payout.
  findByOwnerId(ownerId: string) {
    return this.prisma.transferRecord.findMany({
      where: { booking: { car: { ownerId } } },
      include: { booking: { include: { car: true, payment: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }
}
