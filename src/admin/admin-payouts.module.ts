import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsModule } from 'src/deposits/deposits.module';
import { AdminPayoutsController } from './admin-payouts.controller';
import { AdminPayoutsService } from './admin-payouts.service';
import { AdminDepositsController } from './admin-deposits.controller';

@Module({
  imports: [DepositsModule],
  controllers: [AdminPayoutsController, AdminDepositsController],
  providers: [AdminPayoutsService, PrismaService],
})
export class AdminPayoutsModule {}
