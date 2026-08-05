import { Module, Global } from '@nestjs/common';
import { PrismaService } from 'prisma/prisma.service';

@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService], // Це дозволить іншим модулям використовувати PrismaService
})
export class PrismaModule {}
