import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import { AuthResponse } from './auth.types';
import { toUserResponse } from './auth.mapper';
import { hash, compare } from 'bcryptjs';
import { createHash } from 'crypto';
import ms from 'ms';
import type { StringValue } from 'ms';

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

  private async generateTokens(userId: string, email: string) {
    const accessToken = this.jwt.sign({ sub: userId, email });

    const refreshToken = this.jwt.sign(
      { sub: userId, email },
      {
        secret: this.config.getOrThrow<string>('JWT_REFRESH_SECRET'),
        expiresIn: this.config.get<StringValue>('JWT_REFRESH_EXPIRES_IN', '7d'),
      },
    );

    const expiresIn = this.config.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');
    const expiresAt = new Date(Date.now() + ms(expiresIn as StringValue));

    await this.prisma.refreshToken.create({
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
    const tokenHash = this.hashToken(oldRefreshToken);
    await this.prisma.refreshToken.update({
      where: { tokenHash },
      data: { revokedAt: new Date() },
    });
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    if (user.deletedAt) throw new UnauthorizedException('Invalid credentials');
    if (user.isBlocked) throw new ForbiddenException('Account is blocked');
    const { accessToken, refreshToken } = await this.generateTokens(
      user.id,
      user.email,
    );
    return { accessToken, refreshToken, user: toUserResponse(user) };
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
