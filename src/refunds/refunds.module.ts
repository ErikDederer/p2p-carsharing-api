import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { CancellationService } from './cancellation.service';
import { RefundsRepository } from './refunds.repository';

@Module({
  providers: [CancellationService, RefundsRepository, PrismaService],
  exports: [CancellationService],
})
export class RefundsModule {}
