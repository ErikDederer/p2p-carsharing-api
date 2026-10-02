import { Injectable } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import {
  BookingStatus,
  DepositStatus,
  PaymentStatus,
  TransferStatus,
  User,
} from '@prisma/client';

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

  // Reasons the account can't be deleted yet. Deleting is only allowed
  // once nothing is running and no money is still in flight — otherwise a
  // renter could vanish mid-rental, or an owner before being paid.
  async findDeletionBlockers(userId: string): Promise<string[]> {
    const active = [
      BookingStatus.PENDING,
      BookingStatus.CONFIRMED,
      BookingStatus.IN_PROGRESS,
    ];
    const [
      renterBookings,
      ownerBookings,
      unreleasedDeposits,
      openRefunds,
      unpaidPayouts,
    ] = await Promise.all([
      this.prisma.booking.count({
        where: { renterId: userId, bookingStatus: { in: active } },
      }),
      this.prisma.booking.count({
        where: { car: { ownerId: userId }, bookingStatus: { in: active } },
      }),
      this.prisma.deposit.count({
        where: {
          booking: { renterId: userId },
          status: {
            in: [
              DepositStatus.PENDING,
              DepositStatus.FAILED,
              DepositStatus.AUTHORIZED,
              DepositStatus.CHARGED,
            ],
          },
          capturedAmount: null,
        },
      }),
      this.prisma.refund.count({
        where: {
          payment: { booking: { renterId: userId } },
          status: { in: ['requested', 'pending', 'requires_action'] },
        },
      }),
      this.prisma.booking.count({
        where: {
          car: { ownerId: userId },
          OR: [
            {
              payment: {
                status: { in: [PaymentStatus.HELD, PaymentStatus.ON_HOLD] },
              },
              transferRecord: { is: null },
            },
            {
              transferRecord: {
                status: {
                  in: [
                    TransferStatus.PENDING,
                    TransferStatus.PROCESSING,
                    TransferStatus.FAILED,
                    TransferStatus.DEAD_LETTER,
                  ],
                },
              },
            },
          ],
        },
      }),
    ]);
    return [
      renterBookings && 'ACTIVE_BOOKINGS_AS_RENTER',
      ownerBookings && 'ACTIVE_BOOKINGS_AS_OWNER',
      unreleasedDeposits && 'DEPOSIT_NOT_RELEASED',
      openRefunds && 'REFUND_IN_PROGRESS',
      unpaidPayouts && 'PAYOUT_PENDING',
    ].filter((r): r is string => !!r);
  }

  // Soft delete: also takes the user's listings offline and revokes every
  // refresh token, so open sessions can't mint new access tokens.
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
      this.prisma.car.updateMany({
        where: { ownerId: id, deletedAt: null },
        data: { deletedAt: now },
      }),
    ]);
    return user;
  }
}
