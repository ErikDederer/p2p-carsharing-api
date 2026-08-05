import { Injectable } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';

@Injectable()
export class ConnectRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByUserId(userId: string) {
    return this.prisma.stripeAccount.findUnique({ where: { userId } });
  }

  create(data: { userId: string; stripeAccountId: string }) {
    return this.prisma.stripeAccount.create({ data });
  }

  updateStatus(
    stripeAccountId: string,
    data: {
      chargesEnabled: boolean;
      payoutsEnabled: boolean;
      transfersActive: boolean;
      requirementsDue: string[];
    },
  ) {
    return this.prisma.stripeAccount.update({
      where: { stripeAccountId },
      data,
    });
  }
}
