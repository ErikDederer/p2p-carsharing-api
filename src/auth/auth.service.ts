import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import { AuthResponse } from './auth.types';
import { toUserResponse } from './auth.mapper';
import { hash, compare } from 'bcryptjs';
import { createHash, randomUUID } from 'crypto';
import { ERROR_CODES } from 'src/common/errors/error-codes';
import ms from 'ms';
import type { StringValue } from 'ms';

// A refresh token presented again within this many seconds of being
// rotated is treated as a benign race (e.g. two browser tabs refreshing at
// once) and just rejected. Later than that it's treated as replay of a
// stolen token, and every session of the user is revoked.
const REFRESH_REUSE_GRACE_MS = 10_000;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private async generateTokens(
    userId: string,
    email: string,
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const accessToken = this.jwt.sign({ sub: userId, email });

    // jti makes every refresh token unique — without it two tokens issued
    // to the same user within the same second are byte-identical and the
    // second insert hits the unique index on token_hash.
    const refreshToken = this.jwt.sign(
      { sub: userId, email, jti: randomUUID() },
      {
        secret: this.config.getOrThrow<string>('JWT_REFRESH_SECRET'),
        expiresIn: this.config.get<StringValue>('JWT_REFRESH_EXPIRES_IN', '7d'),
      },
    );

    const expiresIn = this.config.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');
    const expiresAt = new Date(Date.now() + ms(expiresIn as StringValue));

    await tx.refreshToken.create({
      data: { userId, tokenHash: this.hashToken(refreshToken), expiresAt },
    });

    return { accessToken, refreshToken };
  }

  async register(dto: RegisterDto): Promise<AuthResponse> {
    const email = dto.email.toLowerCase().trim();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new ConflictException('Email already in use');

    const hashed = await hash(dto.password, 10);
    const user = await this.prisma.user.create({ data: { email, hashed } });

    const { accessToken, refreshToken } = await this.generateTokens(
      user.id,
      user.email,
    );
    return { accessToken, refreshToken, user: toUserResponse(user) };
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const email = dto.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || user.deletedAt)
      throw new UnauthorizedException('Invalid credentials');

    const valid = await compare(dto.password, user.hashed);
    if (!valid) throw new UnauthorizedException('Invalid credentials');

    if (user.isBlocked) throw new ForbiddenException('Account is blocked');

    const { accessToken, refreshToken } = await this.generateTokens(
      user.id,
      user.email,
    );
    return { accessToken, refreshToken, user: toUserResponse(user) };
  }

  async refresh(
    userId: string,
    oldRefreshToken: string,
  ): Promise<AuthResponse> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) {
      throw new UnauthorizedException('Invalid credentials');
    }
    if (user.isBlocked) {
      throw new ForbiddenException({
        code: ERROR_CODES.ACCOUNT_BLOCKED,
        message: 'Account is blocked',
      });
    }

    const tokenHash = this.hashToken(oldRefreshToken);
    const now = new Date();

    // The conditional updateMany is the atomic claim: of two concurrent
    // refreshes with the same token only one sees count === 1, the other
    // re-evaluates the WHERE after the row lock is released and gets 0.
    // Revoking the old token and storing the new one commit together.
    const tokens = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.refreshToken.updateMany({
        where: { tokenHash, userId, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (claimed.count !== 1) return null;
      return this.generateTokens(user.id, user.email, tx);
    });

    if (!tokens) {
      await this.handleRejectedRefresh(tokenHash, userId, now);
      throw new UnauthorizedException();
    }

    return { ...tokens, user: toUserResponse(user) };
  }

  // Called when a refresh token could not be claimed. If it is a token we
  // issued that was already rotated away a while ago, someone is replaying
  // it — revoke every live session of that user so the thief's copy of the
  // newer token dies too.
  private async handleRejectedRefresh(
    tokenHash: string,
    userId: string,
    now: Date,
  ): Promise<void> {
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
    });
    if (!stored || stored.userId !== userId || !stored.revokedAt) return;
    if (now.getTime() - stored.revokedAt.getTime() < REFRESH_REUSE_GRACE_MS) {
      return;
    }
    await this.revokeAllSessions(userId);
  }

  revokeAllSessions(userId: string) {
    return this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async logout(
    userId: string,
    refreshToken: string,
  ): Promise<{ message: string }> {
    const tokenHash = this.hashToken(refreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { message: 'Logged out successfully' };
  }
}
