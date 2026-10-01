import { Injectable } from '@nestjs/common';
import {
  Prisma,
  PaymentStatus,
  TransferKind,
  TransferStatus,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

export const ALREADY_CLAIMED = Symbol('ALREADY_CLAIMED');

const transferInclude = {
  booking: { include: { car: true, payment: true } },
} satisfies Prisma.TransferRecordInclude;

export type TransferWithBooking = Prisma.TransferRecordGetPayload<{
  include: typeof transferInclude;
}>;

@Injectable()
export class PayoutsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // New payouts only: paid, past the dispute window, no TransferRecord yet.
  // Retries are selected separately (findDueTransfers), so rows waiting on
  // backoff or in DEAD_LETTER can never fill this batch and block others.
  findDuePayments(now: Date, limit = 100) {
    return this.prisma.payment.findMany({
      where: {
        status: PaymentStatus.HELD,
        disputeWindowEndsAt: { lte: now },
        booking: { transferRecord: { is: null } },
      },
      include: {
        booking: { include: { transferRecord: true, car: true } },
      },
      take: limit,
      orderBy: { disputeWindowEndsAt: 'asc' },
    });
  }

  // Transfers to (re)try: PENDING/FAILED whose time has come, plus
  // PROCESSING rows whose worker evidently died (older than the lease).
  findDueTransfers(now: Date, staleBefore: Date, limit = 100) {
    return this.prisma.transferRecord.findMany({
      where: {
        OR: [
          {
            status: { in: [TransferStatus.PENDING, TransferStatus.FAILED] },
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
          },
          { status: TransferStatus.PROCESSING, updatedAt: { lt: staleBefore } },
        ],
      },
      include: transferInclude,
      orderBy: [{ nextAttemptAt: { sort: 'asc', nulls: 'first' } }],
      take: limit,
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
          kind: TransferKind.RENTAL_PAYOUT,
          status: TransferStatus.PROCESSING,
          attempts: 1,
        },
        include: transferInclude,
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

  // Atomic re-claim with the same conditions findDueTransfers used — only
  // one concurrent run can flip the row to PROCESSING.
  async claimRetry(id: string, now: Date, staleBefore: Date) {
    const result = await this.prisma.transferRecord.updateMany({
      where: {
        id,
        OR: [
          {
            status: { in: [TransferStatus.PENDING, TransferStatus.FAILED] },
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
          },
          { status: TransferStatus.PROCESSING, updatedAt: { lt: staleBefore } },
        ],
      },
      data: { status: TransferStatus.PROCESSING, attempts: { increment: 1 } },
    });
    return result.count === 1;
  }

  markFailed(
    id: string,
    attempts: number,
    maxRetries: number,
    error: string,
    nextAttemptAt: Date,
  ) {
    const dead = attempts >= maxRetries;
    return this.prisma.transferRecord.update({
      where: { id },
      data: {
        status: dead ? TransferStatus.DEAD_LETTER : TransferStatus.FAILED,
        lastError: error.slice(0, 2000),
        nextAttemptAt: dead ? null : nextAttemptAt,
      },
    });
  }

  // Admin recovery: retry a dead/failed transfer now with a fresh budget.
  async requeue(bookingId: string) {
    const result = await this.prisma.transferRecord.updateMany({
      where: {
        bookingId,
        status: { in: [TransferStatus.FAILED, TransferStatus.DEAD_LETTER] },
      },
      data: {
        status: TransferStatus.FAILED,
        attempts: 0,
        nextAttemptAt: new Date(),
      },
    });
    return result.count === 1;
  }

  findProblems(limit: number, staleBefore: Date) {
    return this.prisma.transferRecord.findMany({
      where: {
        OR: [
          {
            status: { in: [TransferStatus.FAILED, TransferStatus.DEAD_LETTER] },
          },
          { status: TransferStatus.PROCESSING, updatedAt: { lt: staleBefore } },
        ],
      },
      include: transferInclude,
      orderBy: { updatedAt: 'desc' },
      take: limit,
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
