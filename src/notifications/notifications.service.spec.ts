import { NotificationType } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { NotificationsService } from './notifications.service';

describe('NotificationsService', () => {
  it('enqueues idempotently by dedupe key, inside the given transaction', async () => {
    const tx = { notification: { createMany: jest.fn() } };
    const service = new NotificationsService({} as PrismaService);

    await service.enqueue(
      {
        userId: 'u1',
        type: NotificationType.BOOKING_PAID,
        dedupeKey: 'booking-paid:p1:u1',
        payload: { amountCents: 100 },
      },
      tx as never,
    );

    expect(tx.notification.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: 'u1',
          type: NotificationType.BOOKING_PAID,
          dedupeKey: 'booking-paid:p1:u1',
          payload: { amountCents: 100 },
        },
      ],
      skipDuplicates: true,
    });
  });

  it('does nothing for an empty list', async () => {
    const prisma = { notification: { createMany: jest.fn() } };
    await new NotificationsService(prisma as unknown as PrismaService).enqueue(
      [],
    );
    expect(prisma.notification.createMany).not.toHaveBeenCalled();
  });
});
