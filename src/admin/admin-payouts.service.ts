import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';

@Injectable()
export class AdminPayoutsService {
  constructor(private readonly prisma: PrismaService) {}

  private async findPaymentOrThrow(bookingId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { bookingId },
    });
    if (!payment) {
      throw new NotFoundException('No payment found for this booking');
    }
    return payment;
  }

  // Freezes a payout: the payout job only ever picks up Payment.status ===
  // HELD, so flipping to ON_HOLD is sufficient to stop it — no separate
  // "hold" flag needed.
  async hold(bookingId: string) {
    const payment = await this.findPaymentOrThrow(bookingId);
    if (payment.status !== PaymentStatus.HELD) {
      throw new BadRequestException(
        `Cannot hold a payout in status ${payment.status} — only a payment awaiting payout (HELD) can be put on hold`,
      );
    }
    return this.prisma.payment.update({
      where: { id: payment.id },
      data: { status: PaymentStatus.ON_HOLD },
    });
  }

  // Clears a hold. Rather than triggering the Transfer here directly
  // (which would duplicate the payout job's logic and risk a second
  // code path creating transfers), this just makes the payment eligible
  // again — the job's next tick performs the actual payout.
  async release(bookingId: string) {
    const payment = await this.findPaymentOrThrow(bookingId);
    if (payment.status !== PaymentStatus.ON_HOLD) {
      throw new BadRequestException(
        `Cannot release a payout in status ${payment.status} — only an ON_HOLD payment can be released`,
      );
    }
    return this.prisma.payment.update({
      where: { id: payment.id },
      data: { status: PaymentStatus.HELD, disputeWindowEndsAt: new Date() },
    });
  }
}
