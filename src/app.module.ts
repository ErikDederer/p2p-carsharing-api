import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { LoggerModule } from 'nestjs-pino';
import { AuthModule } from './auth/auth.module';
import { CarModule } from './car/car.module';
import { UsersModule } from './users/users.module';
import { BookingsModule } from './bookings/bookings.module';
import { SlotsModule } from './slots/slots.module';
import { ReviewsModule } from './reviews/reviews.module';
import { MessagesModule } from './messages/messages.module';
import { JwtAuthGuard } from './common/guards/jwt.guard';
import { PrismaModule } from './prisma/prisma.module';
import { HealthModule } from './health/health.module';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { CloudinaryModule } from './common/cloudinary/cloudinary.module';
import { StripeModule } from './common/stripe/stripe.module';
import { ConnectModule } from './connect/connect.module';
import { PaymentsModule } from './payments/payments.module';
import { PayoutsModule } from './payouts/payouts.module';
import { LedgerModule } from './common/ledger/ledger.module';
import { AdminPayoutsModule } from './admin/admin-payouts.module';
import { RefundsModule } from './refunds/refunds.module';
import { DepositsModule } from './deposits/deposits.module';
import { NotificationsModule } from './notifications/notifications.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    LoggerModule.forRoot({
      pinoHttp: {
        customSuccessMessage: (req, res, responseTime) =>
          `${req.method} ${req.url} ${res.statusCode} +${responseTime}ms`,
        customErrorMessage: (req, res, err) =>
          `${req.method} ${req.url} ${res.statusCode} — ${err.message}`,
        redact: ['req.headers.authorization', 'req.headers.cookie'],
        transport:
          process.env.NODE_ENV !== 'production'
            ? {
                target: 'pino-pretty',
                options: {
                  singleLine: true,
                  colorize: true,
                  ignore: 'pid,hostname,req,res,responseTime,context',
                },
              }
            : undefined,
      },
    }),
    AuthModule,
    CarModule,
    UsersModule,
    BookingsModule,
    SlotsModule,
    ReviewsModule,
    MessagesModule,
    PrismaModule,
    ThrottlerModule.forRoot([
      {
        name: 'global',
        ttl: 60000,
        limit: 100,
      },
      // Every named throttler applies to every route (@nestjs/throttler v6),
      // so this one's default must not be stricter than 'global' — it used
      // to cap the whole API at 10 req/min per IP. Sensitive routes tighten
      // it with @Throttle({ auth: { ... } }).
      {
        name: 'auth',
        ttl: 60000,
        limit: 100,
      },
    ]),
    HealthModule,
    CloudinaryModule,
    StripeModule,
    ConnectModule,
    PaymentsModule,
    PayoutsModule,
    LedgerModule,
    AdminPayoutsModule,
    RefundsModule,
    DepositsModule,
    NotificationsModule,
  ],
  controllers: [],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule {}
