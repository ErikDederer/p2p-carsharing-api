import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { PayoutsController } from './payouts.controller';
import { PayoutsRepository } from './payouts.repository';
import { PayoutJobService } from './payout-job.service';

@Module({
  controllers: [PayoutsController],
  providers: [PayoutsRepository, PayoutJobService, PrismaService],
})
export class PayoutsModule {}
