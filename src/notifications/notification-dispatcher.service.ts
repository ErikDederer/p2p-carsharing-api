import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { NotificationStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { MAIL_TRANSPORT, type MailTransport } from './mail-transport';
import {
  NotificationPayload,
  renderNotification,
  SECRET_PAYLOAD_TYPES,
} from './notification-templates';

const LOCK_MS = 2 * 60 * 1000;
const BATCH_SIZE = 50;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

@Injectable()
export class NotificationDispatcherService implements OnModuleInit {
  private readonly logger = new Logger(NotificationDispatcherService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MAIL_TRANSPORT) private readonly transport: MailTransport,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  onModuleInit() {
    const seconds = Number(
      this.config.get<string>('NOTIFICATION_DISPATCH_INTERVAL_SECONDS', '30'),
    );
    const interval = setInterval(() => {
      this.dispatchDue().catch((err) =>
        this.logger.error(`Notification dispatch crashed: ${String(err)}`),
      );
    }, seconds * 1000);
    this.schedulerRegistry.addInterval('notification-dispatch', interval);
  }

  private getMaxAttempts(): number {
    return Number(this.config.get<string>('NOTIFICATION_MAX_ATTEMPTS', '8'));
  }

  async dispatchDue(now = new Date()): Promise<void> {
    const due = await this.prisma.notification.findMany({
      where: {
        status: { in: [NotificationStatus.PENDING, NotificationStatus.FAILED] },
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
          { OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH_SIZE,
    });
    for (const { id } of due) {
      await this.dispatch(id, now);
    }
  }

  // Never throws. At-least-once: a crash between sending and marking SENT
  // re-sends after the lock expires (acceptable for e-mail; the dedupe key
  // already prevents duplicate *events*).
  async dispatch(id: string, now = new Date()): Promise<void> {
    const claimed = await this.prisma.notification.updateMany({
      where: {
        id,
        status: { in: [NotificationStatus.PENDING, NotificationStatus.FAILED] },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      data: {
        lockedUntil: new Date(now.getTime() + LOCK_MS),
        attempts: { increment: 1 },
      },
    });
    if (claimed.count !== 1) return;

    const notification = await this.prisma.notification.findUniqueOrThrow({
      where: { id },
      include: { user: { select: { email: true, deletedAt: true } } },
    });

    try {
      if (notification.user.deletedAt) {
        throw new Error('recipient account was deleted');
      }
      const mail = renderNotification(
        notification.type,
        notification.payload as NotificationPayload,
      );
      await this.transport.send({ to: notification.user.email, ...mail });
      await this.prisma.notification.update({
        where: { id },
        data: {
          status: NotificationStatus.SENT,
          sentAt: new Date(),
          lockedUntil: null,
          lastError: null,
          // One-time links don't stay in the database once delivered
          ...(SECRET_PAYLOAD_TYPES.has(notification.type)
            ? { payload: { redacted: true } }
            : {}),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const dead = notification.attempts >= this.getMaxAttempts();
      await this.prisma.notification
        .update({
          where: { id },
          data: {
            status: dead
              ? NotificationStatus.DEAD_LETTER
              : NotificationStatus.FAILED,
            lastError: message.slice(0, 1000),
            lockedUntil: null,
            nextAttemptAt: dead
              ? null
              : new Date(
                  Date.now() +
                    Math.min(
                      2 ** (notification.attempts - 1) * 60 * 1000,
                      MAX_BACKOFF_MS,
                    ),
                ),
          },
        })
        .catch((e) =>
          this.logger.error(
            `Could not record notification failure: ${String(e)}`,
          ),
        );
      this.logger.warn(
        `Notification ${id} (${notification.type}) attempt ${notification.attempts} failed: ${message}`,
      );
    }
  }
}
