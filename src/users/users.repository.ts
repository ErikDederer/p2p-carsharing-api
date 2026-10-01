import { Injectable } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { User } from '@prisma/client';

@Injectable()
export class UsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  public readonly userResponseSelect = {
    id: true,
    email: true,
    firstName: true,
    lastName: true,
    phone: true,
    avatarUrl: true,
    isBlocked: true,
    createdAt: true,
  };

  // What any signed-in user may see about someone else — no contact
  // details or account flags.
  public readonly publicProfileSelect = {
    id: true,
    firstName: true,
    lastName: true,
    avatarUrl: true,
    createdAt: true,
  };

  async findPublicById(id: string) {
    return this.prisma.user.findUnique({
      where: { id, deletedAt: null },
      select: this.publicProfileSelect,
    });
  }

  async findById(id: string) {
    return this.prisma.user.findUnique({
      where: { id, deletedAt: null },
      select: this.userResponseSelect,
    });
  }

  async findByIdWithSecrets(id: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { id, deletedAt: null },
    });
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { email, deletedAt: null },
    });
  }

  async update(
    id: string,
    data: Partial<Omit<User, 'id' | 'createdAt' | 'hashed'>>,
  ) {
    return this.prisma.user.update({
      where: { id },
      data,
      select: this.userResponseSelect,
    });
  }

  // Revokes every refresh token in the same transaction, so a deleted
  // account can't mint new access tokens from a session that was open.
  async softDelete(id: string) {
    const now = new Date();
    const [user] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: { deletedAt: now },
        select: this.userResponseSelect,
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    return user;
  }
}
