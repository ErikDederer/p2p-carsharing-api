import { Module } from '@nestjs/common';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';
import { BookingExpiryService } from './booking-expiry.service';
import { PrismaService } from 'prisma/prisma.service';
import { AuthModule } from 'src/auth/auth.module';
import { RefundsModule } from 'src/refunds/refunds.module';
import { DepositsModule } from 'src/deposits/deposits.module';

@Module({
  imports: [AuthModule, RefundsModule, DepositsModule],
  controllers: [BookingsController],
  providers: [BookingsService, BookingExpiryService, PrismaService],
})
export class BookingsModule {}
