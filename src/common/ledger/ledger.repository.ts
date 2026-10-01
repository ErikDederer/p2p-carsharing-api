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
  // Zero-amount lines are dropped — e.g. a cancellation fee split entirely
  // to one side shouldn't leave a no-op $0 entry on the other.
  private write(
    lines: LedgerLine[],
    refType: string,
    refId: string,
    currency = 'eur',
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const nonZero = lines.filter((line) => line.amount > 0);
    if (nonZero.length === 0) return Promise.resolve({ count: 0 });
    return tx.ledgerEntry.createMany({
      data: nonZero.map((line) => ({ ...line, refType, refId, currency })),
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

  // Money leaving escrow back to the renter: the mirror image of
  // recordCapture.
  recordRefund(
    refundId: string,
    amount: number,
    currency = 'eur',
    tx?: Prisma.TransactionClient,
  ) {
    return this.write(
      [
        {
          account: LedgerAccount.CASH_CLEARING,
          direction: LedgerDirection.DEBIT,
          amount,
        },
        {
          account: LedgerAccount.PLATFORM_ESCROW,
          direction: LedgerDirection.CREDIT,
          amount,
        },
      ],
      'REFUND',
      refundId,
      currency,
      tx,
    );
  }

  // A refund that Stripe reports as failed/canceled never left the
  // platform: reverse the recordRefund entry so escrow is correct again.
  recordRefundReversal(
    refundId: string,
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
      'REFUND_REVERSAL',
      refundId,
      currency,
      tx,
    );
  }

  // Deposit money landed on the platform balance (a CHARGE_AND_REFUND
  // deposit charged, or an authorization captured for damage).
  recordDepositHeld(
    depositId: string,
    amount: number,
    currency = 'eur',
    tx?: Prisma.TransactionClient,
  ) {
    return this.write(
      [
        {
          account: LedgerAccount.DEPOSIT_HELD,
          direction: LedgerDirection.DEBIT,
          amount,
        },
        {
          account: LedgerAccount.CASH_CLEARING,
          direction: LedgerDirection.CREDIT,
          amount,
        },
      ],
      'DEPOSIT',
      depositId,
      currency,
      tx,
    );
  }

  // Deposit money going back to the renter (refund of a charged deposit,
  // or of the part not kept for damage). Mirror of recordDepositHeld.
  recordDepositReturned(
    depositId: string,
    amount: number,
    currency = 'eur',
    tx?: Prisma.TransactionClient,
  ) {
    return this.write(
      [
        {
          account: LedgerAccount.CASH_CLEARING,
          direction: LedgerDirection.DEBIT,
          amount,
        },
        {
          account: LedgerAccount.DEPOSIT_HELD,
          direction: LedgerDirection.CREDIT,
          amount,
        },
      ],
      'DEPOSIT_RETURN',
      depositId,
      currency,
      tx,
    );
  }
}
