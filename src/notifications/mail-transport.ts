import { Logger } from '@nestjs/common';

export const MAIL_TRANSPORT = 'MAIL_TRANSPORT';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface MailTransport {
  send(message: MailMessage): Promise<void>;
}

// Test delivery: writes the mail to the application log instead of sending
// it. The recipient is masked and the body is omitted unless
// MAIL_LOG_INCLUDE_BODY=true — bodies can contain one-time links, so that
// flag is for local development only, never for a shared environment.
export class LogMailTransport implements MailTransport {
  private readonly logger = new Logger('Mail');

  constructor(private readonly includeBody: boolean) {}

  send(message: MailMessage): Promise<void> {
    const [name, domain] = message.to.split('@');
    const masked = `${name.slice(0, 2)}***@${domain ?? ''}`;
    this.logger.log(
      `to=${masked} subject="${message.subject}"${this.includeBody ? `\n${message.text}` : ''}`,
    );
    return Promise.resolve();
  }
}
