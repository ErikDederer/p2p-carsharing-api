import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from 'prisma/prisma.service';
import { AuthService } from './auth.service';
import { AccountTokensService } from './account-tokens.service';
import { NotificationsService } from 'src/notifications/notifications.service';

describe('AuthService.refresh', () => {
  let service: AuthService;
  let prisma: {
    user: { findUnique: jest.Mock };
    refreshToken: {
      updateMany: jest.Mock;
      create: jest.Mock;
      findUnique: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let jwt: { sign: jest.Mock };

  const user = {
    id: 'u1',
    email: 'renter@example.test',
    firstName: null,
    lastName: null,
    phone: null,
    avatarUrl: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    hashed: 'bcrypt-hash',
    isBlocked: false,
    deletedAt: null,
  };

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(user) },
      refreshToken: {
        updateMany: jest.fn(),
        create: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn(),
      },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    let n = 0;
    jwt = { sign: jest.fn(() => `token-${++n}`) };
    service = new AuthService(
      prisma as unknown as PrismaService,
      jwt as unknown as JwtService,
      {
        get: jest.fn((_key: string, fallback: unknown) => fallback),
        getOrThrow: jest.fn(() => 'refresh-secret'),
      } as unknown as ConfigService,
      {} as AccountTokensService,
      { enqueue: jest.fn() } as unknown as NotificationsService,
    );
  });

  it('rotates: claims the old token and stores a new one in one transaction', async () => {
    prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 1 });

    const result = await service.refresh('u1', 'old-token');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'u1', revokedAt: null }),
      }),
    );
    expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    expect(result.accessToken).toBeDefined();
    expect(result.refreshToken).toBeDefined();
    expect(result.user).not.toHaveProperty('hashed');
  });

  it('adds a unique jti to every refresh token', async () => {
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });

    await service.refresh('u1', 'a');
    await service.refresh('u1', 'b');

    const jtis = jwt.sign.mock.calls
      .map((call) => (call[0] as { jti?: string }).jti)
      .filter(Boolean);
    expect(jtis).toHaveLength(2);
    expect(new Set(jtis).size).toBe(2);
  });

  it('rejects a token that lost a concurrent rotation race without revoking other sessions', async () => {
    prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.refreshToken.findUnique.mockResolvedValue({
      userId: 'u1',
      revokedAt: new Date(Date.now() - 1_000),
    });

    await expect(service.refresh('u1', 'old-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    // only the claim attempt — no revoke-all
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it('revokes every session when an old rotated token is replayed', async () => {
    prisma.refreshToken.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 3 });
    prisma.refreshToken.findUnique.mockResolvedValue({
      userId: 'u1',
      revokedAt: new Date(Date.now() - 60 * 60 * 1000),
    });

    await expect(service.refresh('u1', 'stolen')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(prisma.refreshToken.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'u1', revokedAt: null },
      data: { revokedAt: expect.any(Date) as Date },
    });
  });

  it('does not revoke anything for an unknown token', async () => {
    prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.refreshToken.findUnique.mockResolvedValue(null);

    await expect(service.refresh('u1', 'forged')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a blocked user before touching tokens', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...user, isBlocked: true });

    await expect(service.refresh('u1', 'old-token')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a soft-deleted user', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...user,
      deletedAt: new Date(),
    });

    await expect(service.refresh('u1', 'old-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
