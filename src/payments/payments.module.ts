import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsModule } from 'src/deposits/deposits.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentsRepository } from './payments.repository';
import { WebhookController } from './webhook.controller';
import { WebhookService } from './webhook.service';
import { WebhookEventsRepository } from './webhook-events.repository';

@Module({
  imports: [DepositsModule],
  controllers: [PaymentsController, WebhookController],
  providers: [
    PaymentsService,
    PaymentsRepository,
    WebhookService,
    WebhookEventsRepository,
    PrismaService,
  ],
})
export class PaymentsModule {}
