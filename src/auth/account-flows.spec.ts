import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthTokenPurpose, NotificationType } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { AuthService } from './auth.service';
import { AccountTokensService } from './account-tokens.service';

describe('AuthService — password reset & e-mail verification', () => {
  let service: AuthService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
    };
    refreshToken: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let tokens: { issue: jest.Mock; consume: jest.Mock };
  let notifications: { enqueue: jest.Mock };

  const user = {
    id: 'u1',
    email: 'renter@example.test',
    isBlocked: false,
    isVerified: false,
    deletedAt: null,
  };

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        findUniqueOrThrow: jest.fn().mockResolvedValue(user),
        update: jest.fn(),
      },
      refreshToken: { updateMany: jest.fn() },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    tokens = {
      issue: jest.fn().mockResolvedValue({ id: 't1', token: 'raw-token' }),
      consume: jest.fn().mockResolvedValue('u1'),
    };
    notifications = { enqueue: jest.fn() };
    service = new AuthService(
      prisma as unknown as PrismaService,
      {} as JwtService,
      {
        get: jest.fn((k: string, fallback: unknown) =>
          k === 'APP_PUBLIC_URL' ? 'https://app.example' : fallback,
        ),
      } as unknown as ConfigService,
      tokens as unknown as AccountTokensService,
      notifications as unknown as NotificationsService,
    );
  });

  describe('requestPasswordReset', () => {
    it('issues a 30-minute token and queues the link in one transaction', async () => {
      await service.requestPasswordReset(' Renter@Example.test ');

      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'renter@example.test' },
      });
      expect(tokens.issue).toHaveBeenCalledWith(
        'u1',
        AuthTokenPurpose.PASSWORD_RESET,
        30 * 60 * 1000,
        prisma,
      );
      expect(notifications.enqueue).toHaveBeenCalledWith(
        {
          userId: 'u1',
          type: NotificationType.PASSWORD_RESET,
          dedupeKey: 'password-reset:t1',
          payload: {
            link: 'https://app.example/reset-password?token=raw-token',
            ttlMinutes: 30,
          },
        },
        prisma,
      );
    });

    it.each([
      ['unknown', null],
      ['blocked', { ...user, isBlocked: true }],
      ['deleted', { ...user, deletedAt: new Date() }],
    ])(
      'answers identically for an %s account and sends nothing',
      async (_l, found) => {
        prisma.user.findUnique.mockResolvedValue(found);

        const known = await (async () => {
          prisma.user.findUnique.mockResolvedValueOnce(user);
          return service.requestPasswordReset('a@example.test');
        })();
        notifications.enqueue.mockClear();
        const other = await service.requestPasswordReset('b@example.test');

        expect(other).toEqual(known);
        expect(notifications.enqueue).not.toHaveBeenCalled();
      },
    );
  });

  describe('resetPassword', () => {
    it('sets the new hash and signs out every session', async () => {
      await service.resetPassword('raw-token', 'N3w-P@ssword-123');

      expect(tokens.consume).toHaveBeenCalledWith(
        'raw-token',
        AuthTokenPurpose.PASSWORD_RESET,
        prisma,
      );
      const { data } = prisma.user.update.mock.calls[0][0] as {
        data: { hashed: string };
      };
      expect(data.hashed).toMatch(/^\$2[aby]\$/);
      expect(data.hashed).not.toContain('N3w');
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', revokedAt: null },
        data: { revokedAt: expect.any(Date) as Date },
      });
    });

    it('rejects a used/expired/unknown token', async () => {
      tokens.consume.mockResolvedValue(null);

      await expect(
        service.resetPassword('bad', 'N3w-P@ssword-123'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('rejects a valid token of a blocked account', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...user, isBlocked: true });

      await expect(
        service.resetPassword('raw-token', 'N3w-P@ssword-123'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('e-mail verification', () => {
    it('marks the account verified with a valid token', async () => {
      await service.verifyEmail('raw-token');

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { isVerified: true },
      });
    });

    it('rejects an invalid token', async () => {
      tokens.consume.mockResolvedValue(null);
      await expect(service.verifyEmail('bad')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('does not send a link to an already verified account', async () => {
      prisma.user.findUniqueOrThrow.mockResolvedValue({
        ...user,
        isVerified: true,
      });

      await service.requestEmailVerification('u1');

      expect(tokens.issue).not.toHaveBeenCalled();
    });
  });
});

describe('AccountTokensService', () => {
  let prisma: {
    authToken: {
      updateMany: jest.Mock;
      create: jest.Mock;
      findUniqueOrThrow: jest.Mock;
    };
  };
  let service: AccountTokensService;

  beforeEach(() => {
    prisma = {
      authToken: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn((args: { data: object }) =>
          Promise.resolve({ id: 't1', ...args.data }),
        ),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ userId: 'u1' }),
      },
    };
    service = new AccountTokensService(prisma as unknown as PrismaService);
  });

  it('stores only a hash of a 256-bit token and invalidates older ones', async () => {
    const issued = await service.issue(
      'u1',
      AuthTokenPurpose.PASSWORD_RESET,
      60_000,
    );

    expect(Buffer.from(issued.token, 'base64url')).toHaveLength(32);
    const { data } = prisma.authToken.create.mock.calls[0][0] as {
      data: { tokenHash: string };
    };
    expect(data.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(data.tokenHash).not.toContain(issued.token);
    expect(prisma.authToken.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        purpose: AuthTokenPurpose.PASSWORD_RESET,
        usedAt: null,
      },
      data: { usedAt: expect.any(Date) as Date },
    });
  });

  it('consumes atomically: only an unused, unexpired token of that purpose', async () => {
    await expect(
      service.consume('raw', AuthTokenPurpose.PASSWORD_RESET),
    ).resolves.toBe('u1');

    const { where } = prisma.authToken.updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(where).toMatchObject({
      purpose: AuthTokenPurpose.PASSWORD_RESET,
      usedAt: null,
      expiresAt: { gt: expect.any(Date) as Date },
    });
  });

  it('returns null when the token was already used', async () => {
    prisma.authToken.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.consume('raw', AuthTokenPurpose.EMAIL_VERIFICATION),
    ).resolves.toBeNull();
  });
});
