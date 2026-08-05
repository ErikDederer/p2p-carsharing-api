import { Injectable } from '@nestjs/common';
import { LedgerAccount, LedgerDirection } from '@prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import type { Prisma } from '@prisma/client';

interface LedgerLine {
  account: LedgerAccount;
  direction: LedgerDirection;
  amount: number;
}

@Injectable()
export class LedgerRepository {
  constructor(private readonly prisma: PrismaService) {}

  // `tx` lets callers include the ledger write in the same DB transaction
  // as the state change it documents (e.g. the transfer + Payment update).
  private write(
    lines: LedgerLine[],
    refType: string,
    refId: string,
    currency = 'eur',
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return tx.ledgerEntry.createMany({
      data: lines.map((line) => ({ ...line, refType, refId, currency })),
    });
  }

  // Payment captured on the platform balance: escrow goes up, offset by
  // the cash that came in from the renter's card.
  recordCapture(
    paymentId: string,
    amount: number,
    currency = 'eur',
    tx?: Prisma.TransactionClient,
  ) {
    return this.write(
      [
        {
          account: LedgerAccount.PLATFORM_ESCROW,
          direction: LedgerDirection.DEBIT,
          amount,
        },
        {
          account: LedgerAccount.CASH_CLEARING,
          direction: LedgerDirection.CREDIT,
          amount,
        },
      ],
      'PAYMENT',
      paymentId,
      currency,
      tx,
    );
  }

  // Payout release: escrow is drawn down by the owner's share (now owed
  // out) and the platform's share (now recognized as revenue).
  recordRelease(
    bookingId: string,
    amountOwner: number,
    amountPlatform: number,
    currency = 'eur',
    tx?: Prisma.TransactionClient,
  ) {
    return this.write(
      [
        {
          account: LedgerAccount.OWNER_PAYABLE,
          direction: LedgerDirection.DEBIT,
          amount: amountOwner,
        },
        {
          account: LedgerAccount.PLATFORM_ESCROW,
          direction: LedgerDirection.CREDIT,
          amount: amountOwner,
        },
        {
          account: LedgerAccount.PLATFORM_REVENUE,
          direction: LedgerDirection.DEBIT,
          amount: amountPlatform,
        },
        {
          account: LedgerAccount.PLATFORM_ESCROW,
          direction: LedgerDirection.CREDIT,
          amount: amountPlatform,
        },
      ],
      'TRANSFER',
      bookingId,
      currency,
      tx,
    );
  }
}
