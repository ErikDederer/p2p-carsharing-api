import { Injectable } from '@nestjs/common';
import { AuthTokenPurpose, Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from 'prisma/prisma.service';

const hash = (token: string) =>
  createHash('sha256').update(token).digest('hex');

// One-time tokens for password reset / e-mail verification: 256 random
// bits, only the hash is stored, single use, expiring.
@Injectable()
export class AccountTokensService {
  constructor(private readonly prisma: PrismaService) {}

  // Issuing a new token invalidates the user's older unused ones of the
  // same purpose, so only the most recent link works.
  async issue(
    userId: string,
    purpose: AuthTokenPurpose,
    ttlMs: number,
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<{ id: string; token: string; expiresAt: Date }> {
    const now = new Date();
    await tx.authToken.updateMany({
      where: { userId, purpose, usedAt: null },
      data: { usedAt: now },
    });
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + ttlMs);
    const row = await tx.authToken.create({
      data: { userId, purpose, tokenHash: hash(token), expiresAt },
    });
    return { id: row.id, token, expiresAt };
  }

  // Atomic: of two concurrent uses only one gets the userId back.
  async consume(
    token: string,
    purpose: AuthTokenPurpose,
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string | null> {
    const now = new Date();
    const tokenHash = hash(token);
    const result = await tx.authToken.updateMany({
      where: { tokenHash, purpose, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (result.count !== 1) return null;
    const row = await tx.authToken.findUniqueOrThrow({ where: { tokenHash } });
    return row.userId;
  }
}
