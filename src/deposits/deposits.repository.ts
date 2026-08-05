import { Injectable } from '@nestjs/common';
import {
  Deposit,
  DepositHoldStrategy,
  DepositStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

@Injectable()
export class DepositsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByBookingId(bookingId: string) {
    return this.prisma.deposit.findUnique({ where: { bookingId } });
  }

  create(data: {
    bookingId: string;
    stripePaymentIntentId: string;
    amount: number;
    holdStrategy: DepositHoldStrategy;
  }): Promise<Deposit> {
    return this.prisma.deposit.create({ data });
  }

  updateStripePaymentIntent(id: string, stripePaymentIntentId: string) {
    return this.prisma.deposit.update({
      where: { id },
      data: { stripePaymentIntentId },
    });
  }

  updateStatus(
    id: string,
    status: DepositStatus,
    extra: {
      capturedAmount?: number;
      releasedAt?: Date;
    } = {},
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return tx.deposit.update({ where: { id }, data: { status, ...extra } });
  }
}
