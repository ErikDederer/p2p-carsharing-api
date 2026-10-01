import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { PayoutsRepository } from 'src/payouts/payouts.repository';

const PROCESSING_LEASE_MS = 10 * 60 * 1000;

@Injectable()
export class AdminPayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payoutsRepo: PayoutsRepository,
  ) {}

  // Failed, dead-lettered and stuck transfers — each is money still owed
  // to an owner (amountOwner), with the last error.
  problems() {
    return this.payoutsRepo.findProblems(
      100,
      new Date(Date.now() - PROCESSING_LEASE_MS),
    );
  }

  // Re-queues a FAILED / DEAD_LETTER transfer with a fresh retry budget;
  // the payout job executes it on its next run.
  async retry(bookingId: string) {
    if (!(await this.payoutsRepo.requeue(bookingId))) {
      throw new NotFoundException(
        'No FAILED or DEAD_LETTER transfer for this booking',
      );
    }
    return this.prisma.transferRecord.findUnique({ where: { bookingId } });
  }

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
