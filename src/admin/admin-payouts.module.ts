import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsModule } from 'src/deposits/deposits.module';
import { PaymentsModule } from 'src/payments/payments.module';
import { PayoutsModule } from 'src/payouts/payouts.module';
import { AdminPayoutsController } from './admin-payouts.controller';
import { AdminPayoutsService } from './admin-payouts.service';
import { AdminDepositsController } from './admin-deposits.controller';
import { AdminWebhooksController } from './admin-webhooks.controller';

@Module({
  imports: [DepositsModule, PaymentsModule, PayoutsModule],
  controllers: [
    AdminPayoutsController,
    AdminDepositsController,
    AdminWebhooksController,
  ],
  providers: [AdminPayoutsService, PrismaService],
})
export class AdminPayoutsModule {}
