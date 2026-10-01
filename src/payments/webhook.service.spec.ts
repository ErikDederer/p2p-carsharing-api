import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebhookEventStatus } from '@prisma/client';
import Stripe from 'stripe';
import { WebhookService } from './webhook.service';
import { WebhookEventsRepository } from './webhook-events.repository';
import { WebhookProcessorService } from './webhook-processor.service';

describe('WebhookService', () => {
  let service: WebhookService;
  let stripe: { webhooks: { constructEvent: jest.Mock } };
  let repo: { recordOnce: jest.Mock };
  let processor: { process: jest.Mock };
  let secrets: Record<string, string | undefined>;

  const event = {
    id: 'evt_1',
    type: 'payment_intent.succeeded',
    account: undefined,
    data: { object: { id: 'pi_1' } },
  } as unknown as Stripe.Event;

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    stripe = { webhooks: { constructEvent: jest.fn() } };
    repo = { recordOnce: jest.fn() };
    processor = { process: jest.fn().mockResolvedValue(undefined) };
    secrets = { STRIPE_WEBHOOK_SECRET: 'whsec_platform' };
    service = new WebhookService(
      stripe as unknown as Stripe,
      {
        getOrThrow: jest.fn((k: string) => secrets[k]),
        get: jest.fn((k: string) => secrets[k]),
      } as unknown as ConfigService,
      repo as unknown as WebhookEventsRepository,
      processor as unknown as WebhookProcessorService,
    );
  });

  describe('verifyAndParse', () => {
    it('verifies against the raw body bytes', () => {
      stripe.webhooks.constructEvent.mockReturnValue(event);
      const raw = Buffer.from('{"id":"evt_1"}');

      service.verifyAndParse(raw, 'sig');

      expect(stripe.webhooks.constructEvent).toHaveBeenCalledWith(
        raw,
        'sig',
        'whsec_platform',
      );
    });

    it('accepts events signed with the Connect endpoint secret', () => {
      secrets.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect';
      stripe.webhooks.constructEvent.mockImplementation(
        (_b: Buffer, _s: string, secret: string) => {
          if (secret !== 'whsec_connect') throw new Error('mismatch');
          return event;
        },
      );

      expect(service.verifyAndParse(Buffer.from('{}'), 'sig')).toBe(event);
    });

    it('throws BadRequestException when no secret matches', () => {
      stripe.webhooks.constructEvent.mockImplementation(() => {
        throw new Error('signature mismatch');
      });

      expect(() => service.verifyAndParse(Buffer.from('{}'), 'bad')).toThrow(
        BadRequestException,
      );
    });
  });

  describe('handle', () => {
    it('stores the event, answers, then processes it', async () => {
      repo.recordOnce.mockResolvedValue({
        id: 'row1',
        status: WebhookEventStatus.RECEIVED,
        duplicate: false,
      });

      await expect(service.handle(event)).resolves.toEqual({ received: true });
      expect(repo.recordOnce).toHaveBeenCalledWith(
        expect.objectContaining({ stripeEventId: 'evt_1', objectId: 'pi_1' }),
      );

      await flush();
      expect(processor.process).toHaveBeenCalledWith('row1');
    });

    it('propagates a storage failure so Stripe gets a 5xx and redelivers', async () => {
      repo.recordOnce.mockRejectedValue(new Error('db down'));

      await expect(service.handle(event)).rejects.toThrow('db down');
      await flush();
      expect(processor.process).not.toHaveBeenCalled();
    });

    it('does not reprocess a duplicate of an already processed event', async () => {
      repo.recordOnce.mockResolvedValue({
        id: 'row1',
        status: WebhookEventStatus.PROCESSED,
        duplicate: true,
      });

      await expect(service.handle(event)).resolves.toEqual({
        received: true,
        duplicate: true,
      });
      await flush();
      expect(processor.process).not.toHaveBeenCalled();
    });

    it('treats a redelivery of a FAILED event as a retry (not a lost event)', async () => {
      repo.recordOnce.mockResolvedValue({
        id: 'row1',
        status: WebhookEventStatus.FAILED,
        duplicate: true,
      });

      await service.handle(event);
      await flush();

      expect(processor.process).toHaveBeenCalledWith('row1');
    });
  });
});
