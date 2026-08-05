import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { STRIPE_API_VERSION, STRIPE_CLIENT } from './stripe.constants';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: STRIPE_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new Stripe(config.getOrThrow<string>('STRIPE_SECRET_KEY'), {
          apiVersion: STRIPE_API_VERSION,
          typescript: true,
        }),
    },
  ],
  exports: [STRIPE_CLIENT],
})
export class StripeModule {}
