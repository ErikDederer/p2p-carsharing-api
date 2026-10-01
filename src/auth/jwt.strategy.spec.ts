import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { JwtStrategy } from './jwt.strategy';

describe('JwtStrategy', () => {
  let strategy: JwtStrategy;
  let prisma: { user: { findUnique: jest.Mock } };

  const activeUser = {
    id: 'u1',
    email: 'renter@example.test',
    role: UserRole.user,
    isBlocked: false,
    deletedAt: null,
  };

  beforeEach(() => {
    prisma = { user: { findUnique: jest.fn() } };
    strategy = new JwtStrategy(
      prisma as unknown as PrismaService,
      {
        getOrThrow: jest.fn(() => 'test-secret'),
      } as unknown as ConfigService,
    );
  });

  it('returns only id, email and role for an active user', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    const result = await strategy.validate({ sub: 'u1', email: 'x' });

    expect(result).toEqual({
      id: 'u1',
      email: 'renter@example.test',
      role: UserRole.user,
    });
    expect(result).not.toHaveProperty('hashed');
  });

  it('never selects the password hash', async () => {
    prisma.user.findUnique.mockResolvedValue(activeUser);

    await strategy.validate({ sub: 'u1', email: 'x' });

    const { select } = prisma.user.findUnique.mock.calls[0][0] as {
      select: Record<string, boolean>;
    };
    expect(select.hashed).toBeUndefined();
  });

  it('rejects a user that no longer exists', async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(
      strategy.validate({ sub: 'gone', email: 'x' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a soft-deleted user', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...activeUser,
      deletedAt: new Date(),
    });

    await expect(
      strategy.validate({ sub: 'u1', email: 'x' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a blocked user with ACCOUNT_BLOCKED', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...activeUser,
      isBlocked: true,
    });

    await expect(
      strategy.validate({ sub: 'u1', email: 'x' }),
    ).rejects.toMatchObject({
      constructor: ForbiddenException,
      response: { code: 'ACCOUNT_BLOCKED' },
    });
  });
});
