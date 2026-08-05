import { Module } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';
import { ConnectController } from './connect.controller';
import { ConnectService } from './connect.service';
import { ConnectRepository } from './connect.repository';

@Module({
  controllers: [ConnectController],
  providers: [ConnectService, ConnectRepository, PrismaService],
})
export class ConnectModule {}
