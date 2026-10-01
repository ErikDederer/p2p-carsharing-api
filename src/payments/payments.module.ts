import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsModule } from 'src/deposits/deposits.module';
import { RefundsModule } from 'src/refunds/refunds.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentsRepository } from './payments.repository';
import { WebhookController } from './webhook.controller';
import { WebhookService } from './webhook.service';
import { WebhookEventsRepository } from './webhook-events.repository';
import { WebhookProcessorService } from './webhook-processor.service';
import { StripeSyncService } from './stripe-sync.service';
import { PaymentReconciliationService } from './payment-reconciliation.service';

@Module({
  imports: [DepositsModule, RefundsModule],
  controllers: [PaymentsController, WebhookController],
  providers: [
    PaymentsService,
    PaymentsRepository,
    WebhookService,
    WebhookEventsRepository,
    WebhookProcessorService,
    StripeSyncService,
    PaymentReconciliationService,
    PrismaService,
  ],
  exports: [
    WebhookEventsRepository,
    WebhookProcessorService,
    PaymentReconciliationService,
  ],
})
export class PaymentsModule {}
