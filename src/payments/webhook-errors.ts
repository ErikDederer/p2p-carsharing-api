// Thrown by a webhook handler when retrying can never help (amount
// mismatch, money moved on a PaymentIntent we no longer track, ...). The
// event goes straight to DEAD_LETTER for an admin instead of burning
// retries. Any other error is treated as transient and retried.
export class PermanentWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentWebhookError';
  }
}
