import { Global, Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { LedgerRepository } from './ledger.repository';

@Global()
@Module({
  providers: [LedgerRepository, PrismaService],
  exports: [LedgerRepository],
})
export class LedgerModule {}
