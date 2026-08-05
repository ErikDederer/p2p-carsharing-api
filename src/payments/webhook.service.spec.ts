import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import { DepositStatus, PaymentStatus } from '@prisma/client';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { WebhookService } from './webhook.service';
import { PaymentsRepository } from './payments.repository';
import {
  WebhookEventsRepository,
  DUPLICATE_EVENT,
} from './webhook-events.repository';
import { LedgerRepository } from 'src/common/ledger/ledger.repository';
import { DepositsRepository } from 'src/deposits/deposits.repository';

describe('WebhookService', () => {
  let service: WebhookService;
  let stripe: { webhooks: { constructEvent: jest.Mock } };
  let webhookEventsRepo: { recordOnce: jest.Mock; markProcessed: jest.Mock };
  let paymentsRepo: { findByBookingId: jest.Mock; updateStatus: jest.Mock };
  let ledgerRepo: { recordCapture: jest.Mock };
  let depositsRepo: { findByBookingId: jest.Mock; updateStatus: jest.Mock };

  beforeEach(async () => {
    stripe = { webhooks: { constructEvent: jest.fn() } };
    webhookEventsRepo = { recordOnce: jest.fn(), markProcessed: jest.fn() };
    paymentsRepo = { findByBookingId: jest.fn(), updateStatus: jest.fn() };
    ledgerRepo = { recordCapture: jest.fn() };
    depositsRepo = { findByBookingId: jest.fn(), updateStatus: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookService,
        { provide: STRIPE_CLIENT, useValue: stripe },
        {
          provide: ConfigService,
          useValue: { getOrThrow: jest.fn(() => 'whsec_test') },
        },
        { provide: WebhookEventsRepository, useValue: webhookEventsRepo },
        { provide: PaymentsRepository, useValue: paymentsRepo },
        { provide: LedgerRepository, useValue: ledgerRepo },
        { provide: DepositsRepository, useValue: depositsRepo },
      ],
    }).compile();

    service = module.get(WebhookService);
  });

  describe('verifyAndParse', () => {
    it('throws BadRequestException when the signature is invalid', () => {
      stripe.webhooks.constructEvent.mockImplementation(() => {
        throw new Error('signature mismatch');
      });

      expect(() =>
        service.verifyAndParse(Buffer.from('{}'), 'bad-sig'),
      ).toThrow(BadRequestException);
    });
  });

  describe('handle', () => {
    const paymentIntentEvent = (
      type: string,
      bookingId?: string,
      kind?: string,
    ): any => ({
      id: 'evt_1',
      type,
      data: {
        object: {
          id: 'pi_1',
          metadata: bookingId ? { bookingId, ...(kind ? { kind } : {}) } : {},
        },
      },
    });

    it('short-circuits on a duplicate event without touching Payment state', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue(DUPLICATE_EVENT);

      const result = await service.handle(
        paymentIntentEvent('payment_intent.succeeded', 'booking1'),
      );

      expect(result).toEqual({ received: true, duplicate: true });
      expect(paymentsRepo.findByBookingId).not.toHaveBeenCalled();
    });

    it('moves the Payment to HELD and records the capture in the ledger', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we1' });
      paymentsRepo.findByBookingId.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.CREATED,
        amountTotal: 15000,
        currency: 'eur',
      });

      await service.handle(
        paymentIntentEvent('payment_intent.succeeded', 'booking1'),
      );

      expect(paymentsRepo.updateStatus).toHaveBeenCalledWith(
        'payment1',
        PaymentStatus.HELD,
        { capturedAt: expect.any(Date) },
      );
      expect(ledgerRepo.recordCapture).toHaveBeenCalledWith(
        'payment1',
        15000,
        'eur',
      );
      expect(webhookEventsRepo.markProcessed).toHaveBeenCalledWith('we1');
    });

    it('ignores a redelivered event that would move a terminal payment backwards', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we2' });
      paymentsRepo.findByBookingId.mockResolvedValue({
        id: 'payment1',
        status: PaymentStatus.HELD,
      });

      await service.handle(
        paymentIntentEvent('payment_intent.payment_failed', 'booking1'),
      );

      expect(paymentsRepo.updateStatus).not.toHaveBeenCalled();
      expect(ledgerRepo.recordCapture).not.toHaveBeenCalled();
      expect(webhookEventsRepo.markProcessed).toHaveBeenCalledWith('we2');
    });

    it('records the event but does not throw when no Payment exists for the booking', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we3' });
      paymentsRepo.findByBookingId.mockResolvedValue(null);

      const result = await service.handle(
        paymentIntentEvent('payment_intent.succeeded', 'booking-unknown'),
      );

      expect(result).toEqual({ received: true });
      expect(paymentsRepo.updateStatus).not.toHaveBeenCalled();
    });

    it('ignores event types it does not handle', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we4' });

      await service.handle(paymentIntentEvent('charge.dispute.created'));

      expect(paymentsRepo.findByBookingId).not.toHaveBeenCalled();
      expect(webhookEventsRepo.markProcessed).toHaveBeenCalledWith('we4');
    });

    it('marks the event with an error instead of throwing when processing fails', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we5' });
      paymentsRepo.findByBookingId.mockRejectedValue(new Error('db down'));

      const result = await service.handle(
        paymentIntentEvent('payment_intent.succeeded', 'booking1'),
      );

      expect(result).toEqual({ received: true });
      expect(webhookEventsRepo.markProcessed).toHaveBeenCalledWith(
        'we5',
        'db down',
      );
    });

    it('routes a deposit-kind event to the Deposit, not the Payment', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we6' });
      depositsRepo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.AUTHORIZED,
      });

      await service.handle(
        paymentIntentEvent('payment_intent.succeeded', 'booking1', 'deposit'),
      );

      expect(paymentsRepo.findByBookingId).not.toHaveBeenCalled();
      expect(depositsRepo.updateStatus).toHaveBeenCalledWith(
        'deposit1',
        DepositStatus.CHARGED,
      );
    });

    it('does not clobber a Deposit that already left AUTHORIZED', async () => {
      webhookEventsRepo.recordOnce.mockResolvedValue({ id: 'we7' });
      depositsRepo.findByBookingId.mockResolvedValue({
        id: 'deposit1',
        status: DepositStatus.RELEASED,
      });

      await service.handle(
        paymentIntentEvent(
          'payment_intent.payment_failed',
          'booking1',
          'deposit',
        ),
      );

      expect(depositsRepo.updateStatus).not.toHaveBeenCalled();
    });
  });
});
