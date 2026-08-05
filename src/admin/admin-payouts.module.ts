import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { AdminPayoutsController } from './admin-payouts.controller';
import { AdminPayoutsService } from './admin-payouts.service';

@Module({
  controllers: [AdminPayoutsController],
  providers: [AdminPayoutsService, PrismaService],
})
export class AdminPayoutsModule {}
