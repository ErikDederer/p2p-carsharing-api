import { Injectable } from '@nestjs/common';
import { NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import type { NotificationPayload } from './notification-templates';

export interface EnqueueInput {
  userId: string;
  type: NotificationType;
  // Identifies the business event; the same key is only ever sent once.
  dedupeKey: string;
  payload: NotificationPayload;
}

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  // Pass `tx` to enqueue in the same transaction as the state change it
  // announces (transactional outbox): the mail exists iff the change does.
  async enqueue(
    items: EnqueueInput | EnqueueInput[],
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const list = Array.isArray(items) ? items : [items];
    if (list.length === 0) return;
    await tx.notification.createMany({
      data: list.map((n) => ({
        userId: n.userId,
        type: n.type,
        dedupeKey: n.dedupeKey,
        payload: n.payload,
      })),
      skipDuplicates: true,
    });
  }
}
