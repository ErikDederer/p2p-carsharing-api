import {
  AuthTokenPurpose,
  BookingStatus,
  NotificationType,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { AccountTokensService } from 'src/auth/account-tokens.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { UsersRepository } from 'src/users/users.repository';
import {
  createRenter,
  insertBooking,
  resetDatabase,
  seedMarketplace,
} from './fixtures';

const DAY = 24 * 60 * 60 * 1000;

describe('Account tokens, notifications, deletion rules (PostgreSQL)', () => {
  const prisma = new PrismaService();
  const tokens = new AccountTokensService(prisma);
  const notifications = new NotificationsService(prisma);
  const users = new UsersRepository(prisma);

  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDatabase(prisma));

  it('a reset token works exactly once, even when used concurrently', async () => {
    const user = await createRenter(prisma);
    const { token } = await tokens.issue(
      user.id,
      AuthTokenPurpose.PASSWORD_RESET,
      60_000,
    );

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        tokens.consume(token, AuthTokenPurpose.PASSWORD_RESET),
      ),
    );

    expect(results.filter((r) => r === user.id)).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(4);
  });

  it('a new token invalidates the previous one; tokens are purpose-bound and expire', async () => {
    const user = await createRenter(prisma);
    const first = await tokens.issue(
      user.id,
      AuthTokenPurpose.PASSWORD_RESET,
      60_000,
    );
    const second = await tokens.issue(
      user.id,
      AuthTokenPurpose.PASSWORD_RESET,
      60_000,
    );
    const expired = await tokens.issue(
      user.id,
      AuthTokenPurpose.EMAIL_VERIFICATION,
      -1,
    );

    await expect(
      tokens.consume(first.token, AuthTokenPurpose.PASSWORD_RESET),
    ).resolves.toBeNull();
    await expect(
      tokens.consume(second.token, AuthTokenPurpose.EMAIL_VERIFICATION),
    ).resolves.toBeNull();
    await expect(
      tokens.consume(expired.token, AuthTokenPurpose.EMAIL_VERIFICATION),
    ).resolves.toBeNull();
    await expect(
      tokens.consume(second.token, AuthTokenPurpose.PASSWORD_RESET),
    ).resolves.toBe(user.id);

    const stored = await prisma.authToken.findMany({
      where: { userId: user.id },
    });
    expect(stored.some((t) => t.tokenHash === second.token)).toBe(false);
  });

  it('the same business event is queued only once', async () => {
    const user = await createRenter(prisma);
    const event = {
      userId: user.id,
      type: NotificationType.BOOKING_PAID,
      dedupeKey: 'booking-paid:p1:u1',
      payload: { amountCents: 100 },
    };

    await Promise.all([
      notifications.enqueue(event),
      notifications.enqueue(event),
      notifications.enqueue([event, event]),
    ]);

    expect(await prisma.notification.count()).toBe(1);
  });

  it('blocks deletion while a rental is active, allows it afterwards', async () => {
    const { owner, car } = await seedMarketplace(prisma);
    const renter = await createRenter(prisma);
    const booking = await insertBooking(prisma, {
      carId: car.id,
      renterId: renter.id,
      startAt: new Date(Date.now() + DAY),
      endAt: new Date(Date.now() + 2 * DAY),
      bookingStatus: BookingStatus.CONFIRMED,
    });

    await expect(users.findDeletionBlockers(renter.id)).resolves.toEqual([
      'ACTIVE_BOOKINGS_AS_RENTER',
    ]);
    await expect(users.findDeletionBlockers(owner.id)).resolves.toEqual([
      'ACTIVE_BOOKINGS_AS_OWNER',
    ]);

    await prisma.booking.update({
      where: { id: booking.id },
      data: { bookingStatus: BookingStatus.CANCELLED },
    });
    await expect(users.findDeletionBlockers(owner.id)).resolves.toEqual([]);

    await users.softDelete(owner.id);
    await expect(
      prisma.car.findUniqueOrThrow({ where: { id: car.id } }),
    ).resolves.toMatchObject({ deletedAt: expect.any(Date) as Date });
  });
});
