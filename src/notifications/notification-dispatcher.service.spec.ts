import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { NotificationStatus, NotificationType } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { NotificationDispatcherService } from './notification-dispatcher.service';
import { LogMailTransport } from './mail-transport';
import { renderNotification } from './notification-templates';

describe('NotificationDispatcherService', () => {
  const now = new Date('2026-09-01T12:00:00Z');
  let dispatcher: NotificationDispatcherService;
  let transport: { send: jest.Mock };
  let prisma: {
    notification: {
      updateMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
      findMany: jest.Mock;
    };
  };

  const row = (patch: object = {}) => ({
    id: 'n1',
    type: NotificationType.BOOKING_CONFIRMED,
    attempts: 1,
    payload: {
      car: 'VW Golf',
      startAt: 'a',
      endAt: 'b',
      amountCents: 12345,
      paymentDueAt: 'c',
    },
    user: { email: 'renter@example.test', deletedAt: null },
    ...patch,
  });

  beforeEach(() => {
    transport = { send: jest.fn().mockResolvedValue(undefined) };
    prisma = {
      notification: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(row()),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    dispatcher = new NotificationDispatcherService(
      prisma as unknown as PrismaService,
      transport,
      {
        get: jest.fn((_k: string, fallback: unknown) => fallback),
      } as unknown as ConfigService,
      {} as SchedulerRegistry,
    );
  });

  it('renders and sends, then marks SENT', async () => {
    await dispatcher.dispatch('n1', now);

    expect(transport.send).toHaveBeenCalledWith({
      to: 'renter@example.test',
      subject: 'Your booking was confirmed',
      text: expect.stringContaining('123.45 EUR') as string,
    });
    expect(prisma.notification.update).toHaveBeenCalledWith({
      where: { id: 'n1' },
      data: expect.objectContaining({
        status: NotificationStatus.SENT,
      }) as object,
    });
  });

  it('scrubs one-time links from the payload once sent', async () => {
    prisma.notification.findUniqueOrThrow.mockResolvedValue(
      row({
        type: NotificationType.PASSWORD_RESET,
        payload: { link: 'https://app/reset?token=SECRET', ttlMinutes: 30 },
      }),
    );

    await dispatcher.dispatch('n1', now);

    expect(prisma.notification.update).toHaveBeenCalledWith({
      where: { id: 'n1' },
      data: expect.objectContaining({ payload: { redacted: true } }) as object,
    });
  });

  it('does nothing when another worker claimed it', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });

    await dispatcher.dispatch('n1', now);

    expect(transport.send).not.toHaveBeenCalled();
  });

  it('schedules a retry on delivery failure, then dead-letters', async () => {
    transport.send.mockRejectedValue(new Error('smtp down'));

    await dispatcher.dispatch('n1', now);
    expect(prisma.notification.update).toHaveBeenLastCalledWith({
      where: { id: 'n1' },
      data: expect.objectContaining({
        status: NotificationStatus.FAILED,
        lastError: 'smtp down',
      }) as object,
    });

    prisma.notification.findUniqueOrThrow.mockResolvedValue(
      row({ attempts: 8 }),
    );
    await dispatcher.dispatch('n1', now);
    expect(prisma.notification.update).toHaveBeenLastCalledWith({
      where: { id: 'n1' },
      data: expect.objectContaining({
        status: NotificationStatus.DEAD_LETTER,
        nextAttemptAt: null,
      }) as object,
    });
  });

  it('never sends to a deleted account', async () => {
    prisma.notification.findUniqueOrThrow.mockResolvedValue(
      row({ user: { email: 'x@example.test', deletedAt: new Date() } }),
    );

    await dispatcher.dispatch('n1', now);

    expect(transport.send).not.toHaveBeenCalled();
  });
});

describe('LogMailTransport', () => {
  it('masks the recipient and omits the body by default', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    await new LogMailTransport(false).send({
      to: 'renter@example.test',
      subject: 'Reset your password',
      text: 'https://app/reset?token=SECRET',
    });

    const line = log.mock.calls[0][0] as string;
    expect(line).toContain('re***@example.test');
    expect(line).not.toContain('renter@');
    expect(line).not.toContain('SECRET');
    log.mockRestore();
  });
});

describe('renderNotification', () => {
  it('has a template for every notification type', () => {
    for (const type of Object.values(NotificationType)) {
      const mail = renderNotification(type, {});
      expect(mail.subject.length).toBeGreaterThan(0);
    }
  });
});
