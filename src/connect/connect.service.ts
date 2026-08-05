import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { STRIPE_CLIENT } from 'src/common/stripe/stripe.constants';
import { idempotencyKey } from 'src/common/stripe/idempotency-key.util';
import { ConnectRepository } from './connect.repository';
import { ConnectStatus } from './connect.types';

@Injectable()
export class ConnectService {
  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly repo: ConnectRepository,
    private readonly config: ConfigService,
  ) {}

  // Returns the owner's Express account, creating it on Stripe on first call.
  // Idempotent: a retry for the same user reuses the row we already have —
  // and the Stripe-side create call itself carries a deterministic
  // idempotency key so a network retry can't create a second account either.
  private async getOrCreateAccount(userId: string, email: string) {
    const existing = await this.repo.findByUserId(userId);
    if (existing) return existing;

    const account = await this.stripe.accounts.create(
      {
        type: 'express',
        country: this.config.get<string>('STRIPE_CONNECT_COUNTRY', 'DE'),
        email,
        capabilities: {
          transfers: { requested: true },
        },
      },
      { idempotencyKey: idempotencyKey('connect', 'create-account', userId) },
    );

    return this.repo.create({ userId, stripeAccountId: account.id });
  }

  async createOnboardingLink(userId: string, email: string) {
    const account = await this.getOrCreateAccount(userId, email);

    // No idempotency key here on purpose: onboarding links are short-lived
    // by design and Stripe expects a fresh one on each request (unlike the
    // account itself, which must never be created twice).
    const accountLink = await this.stripe.accountLinks.create({
      account: account.stripeAccountId,
      refresh_url: this.config.getOrThrow<string>('STRIPE_CONNECT_REFRESH_URL'),
      return_url: this.config.getOrThrow<string>('STRIPE_CONNECT_RETURN_URL'),
      type: 'account_onboarding',
    });

    return { url: accountLink.url };
  }

  async getStatus(userId: string): Promise<ConnectStatus> {
    const existing = await this.repo.findByUserId(userId);
    if (!existing) {
      return {
        onboarded: false,
        chargesEnabled: false,
        payoutsEnabled: false,
        transfersActive: false,
        requirementsDue: [],
      };
    }

    // Live-checked against Stripe rather than trusting only our local copy:
    // until the webhook module (branch 4) lands, `account.updated` events
    // aren't consumed yet, so the local row can otherwise go stale.
    const account = await this.stripe.accounts.retrieve(
      existing.stripeAccountId,
    );
    const transfersActive = account.capabilities?.transfers === 'active';
    const requirementsDue = account.requirements?.currently_due ?? [];

    const updated = await this.repo.updateStatus(existing.stripeAccountId, {
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
      transfersActive,
      requirementsDue,
    });

    return {
      onboarded: true,
      chargesEnabled: updated.chargesEnabled,
      payoutsEnabled: updated.payoutsEnabled,
      transfersActive: updated.transfersActive,
      requirementsDue: updated.requirementsDue,
    };
  }
}
