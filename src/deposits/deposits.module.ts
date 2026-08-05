import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { DepositsService } from './deposits.service';
import { DepositsRepository } from './deposits.repository';

@Module({
  providers: [DepositsService, DepositsRepository, PrismaService],
  exports: [DepositsService, DepositsRepository],
})
export class DepositsModule {}
