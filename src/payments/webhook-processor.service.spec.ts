import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { WebhookEventStatus } from '@prisma/client';
import { WebhookProcessorService } from './webhook-processor.service';
import { WebhookEventsRepository } from './webhook-events.repository';
import { StripeSyncService } from './stripe-sync.service';
import { PermanentWebhookError } from './webhook-errors';

describe('WebhookProcessorService', () => {
  let processor: WebhookProcessorService;
  let repo: {
    claim: jest.Mock;
    markProcessed: jest.Mock;
    markFailed: jest.Mock;
    findDueIds: jest.Mock;
  };
  let sync: {
    syncPaymentIntent: jest.Mock;
    syncRefund: jest.Mock;
    syncDispute: jest.Mock;
    syncAccount: jest.Mock;
  };

  const row = (patch: object = {}) => ({
    id: 'row1',
    stripeEventId: 'evt_1',
    type: 'payment_intent.succeeded',
    objectId: 'pi_1',
    attempts: 1,
    status: WebhookEventStatus.PROCESSING,
    ...patch,
  });

  beforeEach(() => {
    repo = {
      claim: jest.fn().mockResolvedValue(row()),
      markProcessed: jest.fn().mockResolvedValue({}),
      markFailed: jest.fn().mockResolvedValue({}),
      findDueIds: jest.fn().mockResolvedValue([]),
    };
    sync = {
      syncPaymentIntent: jest.fn(),
      syncRefund: jest.fn(),
      syncDispute: jest.fn(),
      syncAccount: jest.fn(),
    };
    processor = new WebhookProcessorService(
      repo as unknown as WebhookEventsRepository,
      sync as unknown as StripeSyncService,
      {
        get: jest.fn((_k: string, fallback: unknown) => fallback),
      } as unknown as ConfigService,
      {} as SchedulerRegistry,
    );
  });

  it('dispatches by event type and marks the event processed', async () => {
    await processor.process('row1');

    expect(sync.syncPaymentIntent).toHaveBeenCalledWith('pi_1');
    expect(repo.markProcessed).toHaveBeenCalledWith('row1');
  });

  it.each([
    ['refund.updated', 're_1', 'syncRefund'],
    ['charge.dispute.created', 'dp_1', 'syncDispute'],
    ['account.updated', 'acct_1', 'syncAccount'],
  ])('routes %s to %s', async (type, objectId, method) => {
    repo.claim.mockResolvedValue(row({ type, objectId }));

    await processor.process('row1');

    expect(sync[method as keyof typeof sync]).toHaveBeenCalledWith(objectId);
  });

  it('does nothing when another worker holds the event', async () => {
    repo.claim.mockResolvedValue(null);

    await processor.process('row1');

    expect(sync.syncPaymentIntent).not.toHaveBeenCalled();
    expect(repo.markProcessed).not.toHaveBeenCalled();
  });

  it('marks unhandled event types processed without side effects', async () => {
    repo.claim.mockResolvedValue(row({ type: 'customer.created' }));

    await processor.process('row1');

    expect(repo.markProcessed).toHaveBeenCalledWith('row1');
  });

  it('schedules a retry with backoff instead of marking a failed event processed', async () => {
    sync.syncPaymentIntent.mockRejectedValue(new Error('No Payment row yet'));
    repo.claim.mockResolvedValue(row({ attempts: 3 }));
    const before = Date.now();

    await processor.process('row1');

    expect(repo.markProcessed).not.toHaveBeenCalled();
    const [, message, nextAttemptAt] = repo.markFailed.mock.calls[0] as [
      string,
      string,
      Date,
    ];
    expect(message).toBe('No Payment row yet');
    // attempt 3 -> 4 minutes
    expect(nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(
      4 * 60 * 1000 - 50,
    );
  });

  it('dead-letters a permanent error immediately', async () => {
    sync.syncPaymentIntent.mockRejectedValue(
      new PermanentWebhookError('amount mismatch'),
    );

    await processor.process('row1');

    expect(repo.markFailed).toHaveBeenCalledWith(
      'row1',
      'amount mismatch',
      null,
    );
  });

  it('dead-letters once the attempt budget is used up', async () => {
    sync.syncPaymentIntent.mockRejectedValue(new Error('still failing'));
    repo.claim.mockResolvedValue(row({ attempts: 12 }));

    await processor.process('row1');

    expect(repo.markFailed).toHaveBeenCalledWith('row1', 'still failing', null);
  });

  it('never throws, even if recording the failure fails', async () => {
    sync.syncPaymentIntent.mockRejectedValue(new Error('boom'));
    repo.markFailed.mockRejectedValue(new Error('db down'));

    await expect(processor.process('row1')).resolves.toBeUndefined();
  });

  it('processes due events one by one, isolating failures', async () => {
    repo.findDueIds.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    repo.claim
      .mockResolvedValueOnce(row({ id: 'a' }))
      .mockResolvedValueOnce(row({ id: 'b' }));
    sync.syncPaymentIntent
      .mockRejectedValueOnce(new Error('a failed'))
      .mockResolvedValueOnce(undefined);

    await processor.processDue();

    expect(repo.markFailed).toHaveBeenCalledWith(
      'a',
      'a failed',
      expect.any(Date),
    );
    expect(repo.markProcessed).toHaveBeenCalledWith('b');
  });
});
