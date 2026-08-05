import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ConnectService } from './connect.service';
import { ConnectRepository } from './connect.repository';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';

describe('ConnectService', () => {
  let service: ConnectService;
  let stripe: {
    accounts: { create: jest.Mock; retrieve: jest.Mock };
    accountLinks: { create: jest.Mock };
  };
  let repo: {
    findByUserId: jest.Mock;
    create: jest.Mock;
    updateStatus: jest.Mock;
  };

  beforeEach(async () => {
    stripe = {
      accounts: { create: jest.fn(), retrieve: jest.fn() },
      accountLinks: { create: jest.fn() },
    };
    repo = {
      findByUserId: jest.fn(),
      create: jest.fn(),
      updateStatus: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ConnectService,
        { provide: STRIPE_CLIENT, useValue: stripe },
        { provide: ConnectRepository, useValue: repo },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((_key: string, fallback: unknown) => fallback),
            getOrThrow: jest.fn((key: string) => `https://example.test/${key}`),
          },
        },
      ],
    }).compile();

    service = module.get(ConnectService);
  });

  it('creates a Stripe Express account on first onboarding-link request', async () => {
    repo.findByUserId.mockResolvedValue(null);
    stripe.accounts.create.mockResolvedValue({ id: 'acct_123' });
    repo.create.mockResolvedValue({
      id: 'row1',
      userId: 'u1',
      stripeAccountId: 'acct_123',
    });
    stripe.accountLinks.create.mockResolvedValue({
      url: 'https://stripe.test/link',
    });

    const result = await service.createOnboardingLink(
      'u1',
      'owner@example.com',
    );

    expect(stripe.accounts.create).toHaveBeenCalledTimes(1);
    expect(stripe.accounts.create.mock.calls[0][1]).toEqual({
      idempotencyKey: 'connect:create-account:u1',
    });
    expect(repo.create).toHaveBeenCalledWith({
      userId: 'u1',
      stripeAccountId: 'acct_123',
    });
    expect(result).toEqual({ url: 'https://stripe.test/link' });
  });

  it('reuses the existing Stripe account instead of creating a new one', async () => {
    repo.findByUserId.mockResolvedValue({
      id: 'row1',
      userId: 'u1',
      stripeAccountId: 'acct_existing',
    });
    stripe.accountLinks.create.mockResolvedValue({
      url: 'https://stripe.test/link2',
    });

    await service.createOnboardingLink('u1', 'owner@example.com');

    expect(stripe.accounts.create).not.toHaveBeenCalled();
    expect(stripe.accountLinks.create).toHaveBeenCalledWith(
      expect.objectContaining({ account: 'acct_existing' }),
    );
  });

  it('returns not-onboarded status when no Stripe account exists yet', async () => {
    repo.findByUserId.mockResolvedValue(null);

    const status = await service.getStatus('u1');

    expect(status).toEqual({
      onboarded: false,
      chargesEnabled: false,
      payoutsEnabled: false,
      transfersActive: false,
      requirementsDue: [],
    });
    expect(stripe.accounts.retrieve).not.toHaveBeenCalled();
  });

  it('syncs status live from Stripe when an account already exists', async () => {
    repo.findByUserId.mockResolvedValue({ stripeAccountId: 'acct_123' });
    stripe.accounts.retrieve.mockResolvedValue({
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: 'active' },
      requirements: { currently_due: [] },
    });
    repo.updateStatus.mockResolvedValue({
      chargesEnabled: true,
      payoutsEnabled: true,
      transfersActive: true,
      requirementsDue: [],
    });

    const status = await service.getStatus('u1');

    expect(status.onboarded).toBe(true);
    expect(status.transfersActive).toBe(true);
    expect(repo.updateStatus).toHaveBeenCalledWith('acct_123', {
      chargesEnabled: true,
      payoutsEnabled: true,
      transfersActive: true,
      requirementsDue: [],
    });
  });

  it('treats a non-active transfers capability as not transfersActive', async () => {
    repo.findByUserId.mockResolvedValue({ stripeAccountId: 'acct_123' });
    stripe.accounts.retrieve.mockResolvedValue({
      charges_enabled: true,
      payouts_enabled: false,
      capabilities: { transfers: 'pending' },
      requirements: { currently_due: ['individual.verification.document'] },
    });
    repo.updateStatus.mockResolvedValue({
      chargesEnabled: true,
      payoutsEnabled: false,
      transfersActive: false,
      requirementsDue: ['individual.verification.document'],
    });

    const status = await service.getStatus('u1');

    expect(status.transfersActive).toBe(false);
    expect(status.requirementsDue).toEqual([
      'individual.verification.document',
    ]);
  });
});
