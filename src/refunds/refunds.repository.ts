import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

@Injectable()
export class RefundsRepository {
  constructor(private readonly prisma: PrismaService) {}

  create(
    data: {
      paymentId: string;
      amount: number;
      reason: string;
      stripeRefundId: string;
      status: string;
    },
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return tx.refund.create({ data });
  }
}
