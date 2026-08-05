import { Injectable } from '@nestjs/common';
import { Payment, PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

@Injectable()
export class PaymentsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByBookingId(bookingId: string) {
    return this.prisma.payment.findUnique({ where: { bookingId } });
  }

  create(data: {
    bookingId: string;
    stripePaymentIntentId: string;
    amountTotal: number;
    platformFeeAmount: number;
    ownerAmount: number;
    currency: string;
  }): Promise<Payment> {
    return this.prisma.payment.create({ data });
  }

  updateStripePaymentIntent(
    id: string,
    data: { stripePaymentIntentId: string; status: PaymentStatus },
  ) {
    return this.prisma.payment.update({ where: { id }, data });
  }

  updateStatus(
    id: string,
    status: PaymentStatus,
    extra: { capturedAt?: Date } = {},
  ) {
    return this.prisma.payment.update({
      where: { id },
      data: { status, ...extra },
    });
  }
}
