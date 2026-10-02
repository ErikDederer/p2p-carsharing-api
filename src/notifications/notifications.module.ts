import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from 'prisma/prisma.service';
import { LogMailTransport, MAIL_TRANSPORT } from './mail-transport';
import { NotificationsService } from './notifications.service';
import { NotificationDispatcherService } from './notification-dispatcher.service';

// Global: any module can enqueue a notification. Only the log transport
// (test delivery) exists for now — a real e-mail provider plugs in here.
@Global()
@Module({
  providers: [
    NotificationsService,
    NotificationDispatcherService,
    PrismaService,
    {
      provide: MAIL_TRANSPORT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new LogMailTransport(
          config.get<string>('MAIL_LOG_INCLUDE_BODY', 'false') === 'true',
        ),
    },
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
