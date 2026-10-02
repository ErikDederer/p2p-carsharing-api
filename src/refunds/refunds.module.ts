import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsModule } from 'src/deposits/deposits.module';
import { CancellationService } from './cancellation.service';
import { RefundsProcessor } from './refunds-processor.service';

@Module({
  imports: [DepositsModule],
  providers: [CancellationService, RefundsProcessor, PrismaService],
  exports: [CancellationService, RefundsProcessor],
})
export class RefundsModule {}
