import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsService } from './deposits.service';
import { DepositsRepository } from './deposits.repository';
import { DepositReleaseService } from './deposit-release.service';

@Module({
  providers: [
    DepositsService,
    DepositsRepository,
    DepositReleaseService,
    PrismaService,
  ],
  exports: [DepositsService, DepositsRepository],
})
export class DepositsModule {}
