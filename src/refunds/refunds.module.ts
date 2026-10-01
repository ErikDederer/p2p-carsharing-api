import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { CancellationService } from './cancellation.service';
import { RefundsRepository } from './refunds.repository';
import { DepositsModule } from 'src/deposits/deposits.module';

@Module({
  imports: [DepositsModule],
  providers: [CancellationService, RefundsRepository, PrismaService],
  exports: [CancellationService],
})
export class RefundsModule {}
