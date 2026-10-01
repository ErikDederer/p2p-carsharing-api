import { Injectable } from '@nestjs/common';
import { Prisma, WebhookEventStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

export const DUPLICATE_EVENT = Symbol('DUPLICATE_EVENT');

export type RecordedEvent = {
  id: string;
  status: WebhookEventStatus;
  duplicate: boolean;
};

@Injectable()
export class WebhookEventsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // Durable receipt. A redelivery of a known event returns the existing
  // row (duplicate: true) instead of throwing — whether it still needs
  // processing is then decided by its status, not by the fact it exists.
  async recordOnce(event: {
    stripeEventId: string;
    type: string;
    account?: string | null;
    objectId?: string | null;
    payload: unknown;
  }): Promise<RecordedEvent> {
    try {
      const row = await this.prisma.webhookEvent.create({
        data: {
          stripeEventId: event.stripeEventId,
          type: event.type,
          account: event.account ?? null,
          objectId: event.objectId ?? null,
          // Normalize to a plain JSON value — Stripe.Event objects carry
          // fields Prisma's Json input type won't accept as-is.
          payload: JSON.parse(
            JSON.stringify(event.payload),
          ) as Prisma.InputJsonValue,
        },
        select: { id: true, status: true },
      });
      return { ...row, duplicate: false };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await this.prisma.webhookEvent.findUniqueOrThrow({
          where: { stripeEventId: event.stripeEventId },
          select: { id: true, status: true },
        });
        return { ...existing, duplicate: true };
      }
      throw err;
    }
  }

  // Atomic claim: only one worker can move a row into PROCESSING. Claimable
  // are fresh rows, failed rows whose backoff elapsed, and PROCESSING rows
  // whose lock expired (the worker crashed or the process restarted).
  async claim(id: string, now: Date, lockMs: number) {
    const result = await this.prisma.webhookEvent.updateMany({
      where: { id, ...this.claimableWhere(now) },
      data: {
        status: WebhookEventStatus.PROCESSING,
        lockedUntil: new Date(now.getTime() + lockMs),
        attempts: { increment: 1 },
      },
    });
    if (result.count !== 1) return null;
    return this.prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
  }

  findDueIds(now: Date, freshGraceMs: number, limit: number) {
    return this.prisma.webhookEvent.findMany({
      where: {
        ...this.claimableWhere(now),
        // Fresh rows are normally processed right after receipt; the job
        // only picks them up if that didn't happen within the grace period.
        NOT: {
          status: WebhookEventStatus.RECEIVED,
          createdAt: { gt: new Date(now.getTime() - freshGraceMs) },
        },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  }

  markProcessed(id: string) {
    return this.prisma.webhookEvent.update({
      where: { id },
      data: {
        status: WebhookEventStatus.PROCESSED,
        processedAt: new Date(),
        lockedUntil: null,
        nextAttemptAt: null,
        error: null,
      },
    });
  }

  markFailed(id: string, error: string, nextAttemptAt: Date | null) {
    return this.prisma.webhookEvent.update({
      where: { id },
      data: {
        status: nextAttemptAt
          ? WebhookEventStatus.FAILED
          : WebhookEventStatus.DEAD_LETTER,
        error: error.slice(0, 2000),
        nextAttemptAt,
        lockedUntil: null,
      },
    });
  }

  // Admin recovery: put a failed/dead event back in the queue with a fresh
  // attempt budget.
  async requeue(id: string) {
    const result = await this.prisma.webhookEvent.updateMany({
      where: {
        id,
        status: {
          in: [WebhookEventStatus.FAILED, WebhookEventStatus.DEAD_LETTER],
        },
      },
      data: {
        status: WebhookEventStatus.RECEIVED,
        attempts: 0,
        nextAttemptAt: null,
        lockedUntil: null,
      },
    });
    return result.count === 1;
  }

  findById(id: string) {
    return this.prisma.webhookEvent.findUnique({ where: { id } });
  }

  list(status: WebhookEventStatus | undefined, limit: number) {
    return this.prisma.webhookEvent.findMany({
      where: status ? { status } : {},
      select: {
        id: true,
        stripeEventId: true,
        type: true,
        account: true,
        objectId: true,
        status: true,
        attempts: true,
        nextAttemptAt: true,
        processedAt: true,
        error: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  private claimableWhere(now: Date): Prisma.WebhookEventWhereInput {
    return {
      OR: [
        { status: WebhookEventStatus.RECEIVED },
        {
          status: WebhookEventStatus.FAILED,
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
        {
          status: WebhookEventStatus.PROCESSING,
          lockedUntil: { lt: now },
        },
      ],
    };
  }
}
