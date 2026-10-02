import { NotificationType } from '@prisma/client';

export type NotificationPayload = Record<string, string | number | null>;

export interface RenderedMail {
  subject: string;
  text: string;
}

const eur = (cents: unknown) =>
  typeof cents === 'number' ? `${(cents / 100).toFixed(2)} EUR` : '';

// Plain-text templates. Wording is a placeholder for product/legal review
// (and translation); the data each one needs is the contract.
export function renderNotification(
  type: NotificationType,
  p: NotificationPayload,
): RenderedMail {
  switch (type) {
    case NotificationType.BOOKING_REQUESTED:
      return {
        subject: 'New booking request',
        text: `You have a new booking request for ${p.car} from ${p.startAt} to ${p.endAt}. Open the app to confirm or decline it.`,
      };
    case NotificationType.BOOKING_CONFIRMED:
      return {
        subject: 'Your booking was confirmed',
        text: `Your booking of ${p.car} (${p.startAt} – ${p.endAt}) was confirmed. Please pay ${eur(p.amountCents)} before ${p.paymentDueAt}, otherwise the booking expires.`,
      };
    case NotificationType.BOOKING_PAID:
      return {
        subject: 'Payment received',
        text: `Payment of ${eur(p.amountCents)} for the booking of ${p.car} (${p.startAt} – ${p.endAt}) was received.`,
      };
    case NotificationType.BOOKING_CANCELLED:
      return {
        subject: 'Booking cancelled',
        text: `The booking of ${p.car} (${p.startAt} – ${p.endAt}) was cancelled by the ${p.cancelledBy}.`,
      };
    case NotificationType.BOOKING_EXPIRED:
      return {
        subject: 'Booking expired',
        text: `The booking of ${p.car} (${p.startAt} – ${p.endAt}) expired (${p.reason}). The dates are free again.`,
      };
    case NotificationType.REFUND_SUCCEEDED:
      return {
        subject: 'Refund completed',
        text: `Your refund of ${eur(p.amountCents)} was completed. Depending on your bank it can take a few days to appear.`,
      };
    case NotificationType.REFUND_FAILED:
      return {
        subject: 'Refund could not be completed',
        text: `We could not refund ${eur(p.amountCents)} to your card. Our support team will contact you.`,
      };
    case NotificationType.PAYOUT_FAILED:
      return {
        subject: 'Payout problem',
        text: `We could not transfer ${eur(p.amountCents)} to your payout account. Please check your payout settings; we will retry.`,
      };
    case NotificationType.PASSWORD_RESET:
      return {
        subject: 'Reset your password',
        text: `Use this link within ${p.ttlMinutes} minutes to set a new password: ${p.link}\nIf you didn't request this, ignore this e-mail.`,
      };
    case NotificationType.EMAIL_VERIFICATION:
      return {
        subject: 'Confirm your e-mail address',
        text: `Confirm your e-mail address with this link (valid ${p.ttlHours} hours): ${p.link}`,
      };
  }
}

// Types whose payload carries a one-time secret (link with a token).
export const SECRET_PAYLOAD_TYPES = new Set<NotificationType>([
  NotificationType.PASSWORD_RESET,
  NotificationType.EMAIL_VERIFICATION,
]);

// Common booking fields for notification payloads.
export function bookingSummary(
  booking: { startAt: Date; endAt: Date },
  car: { brand: string; model: string },
): NotificationPayload {
  return {
    car: `${car.brand} ${car.model}`,
    startAt: booking.startAt.toISOString(),
    endAt: booking.endAt.toISOString(),
  };
}
