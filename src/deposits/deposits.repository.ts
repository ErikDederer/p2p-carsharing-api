import { Injectable } from '@nestjs/common';
import {
  Deposit,
  DepositActionType,
  DepositHoldStrategy,
  DepositStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

// Deposit states that still have money (or a hold, or a pending card
// attempt) to give back.
export const RELEASABLE_DEPOSIT_STATUSES: DepositStatus[] = [
  DepositStatus.PENDING,
  DepositStatus.FAILED,
  DepositStatus.AUTHORIZED,
  DepositStatus.CHARGED,
];

type Tx = Prisma.TransactionClient | PrismaService;

@Injectable()
export class DepositsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByBookingId(bookingId: string) {
    return this.prisma.deposit.findUnique({ where: { bookingId } });
  }

  create(data: {
    bookingId: string;
    stripePaymentIntentId: string;
    amount: number;
    holdStrategy: DepositHoldStrategy;
  }): Promise<Deposit> {
    return this.prisma.deposit.create({ data });
  }

  updateStripePaymentIntent(id: string, stripePaymentIntentId: string) {
    return this.prisma.deposit.update({
      where: { id },
      data: { stripePaymentIntentId, status: DepositStatus.PENDING },
    });
  }

  updateStatus(
    id: string,
    status: DepositStatus,
    extra: {
      capturedAmount?: number;
      releasedAt?: Date;
    } = {},
    tx: Tx = this.prisma,
  ) {
    return tx.deposit.update({ where: { id }, data: { status, ...extra } });
  }

  // Short exclusive lease on a deposit: the release job and an admin
  // capture can never act on Stripe for the same deposit at once.
  async lock(id: string, now: Date, lockMs: number): Promise<Deposit | null> {
    const result = await this.prisma.deposit.updateMany({
      where: {
        id,
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      data: { lockedUntil: new Date(now.getTime() + lockMs) },
    });
    if (result.count !== 1) return null;
    return this.prisma.deposit.findUniqueOrThrow({ where: { id } });
  }

  unlock(id: string, tx: Tx = this.prisma) {
    return tx.deposit.update({ where: { id }, data: { lockedUntil: null } });
  }

  // Release as soon as `at` — never pushes an earlier due date later.
  async scheduleRelease(bookingId: string, at: Date, tx: Tx = this.prisma) {
    await tx.deposit.updateMany({
      where: {
        bookingId,
        status: { in: RELEASABLE_DEPOSIT_STATUSES },
        capturedAmount: null,
        OR: [{ releaseDueAt: null }, { releaseDueAt: { gt: at } }],
      },
      data: { releaseDueAt: at },
    });
  }

  // Due for release and not frozen by an open claim/dispute (the rental
  // Payment ON_HOLD — the same signal that stops the owner payout).
  findDueForRelease(now: Date, limit: number) {
    return this.prisma.deposit.findMany({
      where: {
        status: { in: RELEASABLE_DEPOSIT_STATUSES },
        capturedAmount: null,
        releaseDueAt: { lte: now },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
        booking: {
          OR: [
            { payment: { is: null } },
            { payment: { status: { not: PaymentStatus.ON_HOLD } } },
          ],
        },
      },
      select: { id: true },
      orderBy: { releaseDueAt: 'asc' },
      take: limit,
    });
  }

  recordAction(
    data: {
      depositId: string;
      type: DepositActionType;
      amount?: number;
      reason?: string;
      actorId?: string | null;
      stripeObjectId?: string | null;
    },
    tx: Tx = this.prisma,
  ) {
    return tx.depositAction.create({ data });
  }

  findWithProblems(limit: number) {
    return this.prisma.deposit.findMany({
      where: {
        OR: [{ lastError: { not: null } }, { status: DepositStatus.EXPIRED }],
      },
      include: { actions: { orderBy: { createdAt: 'desc' }, take: 5 } },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }
}
