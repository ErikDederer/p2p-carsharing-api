import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

export const DUPLICATE_EVENT = Symbol('DUPLICATE_EVENT');

@Injectable()
export class WebhookEventsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // Returns DUPLICATE_EVENT instead of throwing when the unique constraint
  // on stripeEventId is hit — that's the expected, common case for a
  // redelivered webhook, not an error.
  async recordOnce(event: {
    stripeEventId: string;
    type: string;
    payload: unknown;
  }): Promise<{ id: string } | typeof DUPLICATE_EVENT> {
    try {
      return await this.prisma.webhookEvent.create({
        data: {
          stripeEventId: event.stripeEventId,
          type: event.type,
          // Normalize to a plain JSON value — Stripe.Event objects carry
          // fields Prisma's Json input type won't accept as-is.
          payload: JSON.parse(
            JSON.stringify(event.payload),
          ) as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        return DUPLICATE_EVENT;
      }
      throw err;
    }
  }

  markProcessed(id: string, error?: string) {
    return this.prisma.webhookEvent.update({
      where: { id },
      data: { processedAt: new Date(), error: error ?? null },
    });
  }
}
