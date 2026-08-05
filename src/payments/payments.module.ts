import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentsRepository } from './payments.repository';

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService, PaymentsRepository, PrismaService],
})
export class PaymentsModule {}
