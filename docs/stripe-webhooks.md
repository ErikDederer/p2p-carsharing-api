# Stripe webhooks

Endpoint: `POST /api/v1/payments/webhook` (public, verified by signature
over the raw request body).

## How events are handled

1. Signature verified (`STRIPE_WEBHOOK_SECRET`, or
   `STRIPE_CONNECT_WEBHOOK_SECRET` for the Connect endpoint).
2. The event is stored in `webhook_events` (unique on the Stripe event id).
   **Only after that** the endpoint answers `200`. If storing fails the
   endpoint answers `5xx` and Stripe redelivers.
3. The event is applied right after the response. Handlers re-read the
   object from Stripe (PaymentIntent / Refund / Dispute / Account), so
   duplicate and out-of-order deliveries are harmless.
4. On failure the row becomes `FAILED` and is retried by the retry job
   (backoff 1, 2, 4 … min, max 1 h, `WEBHOOK_MAX_ATTEMPTS`), then
   `DEAD_LETTER`. Errors that retrying can't fix (amount/currency/booking
   mismatch, money moved on a replaced PaymentIntent) go to `DEAD_LETTER`
   immediately.
5. A worker that dies mid-processing leaves a `PROCESSING` row whose lock
   expires after 5 min; the retry job picks it up again.
6. Independently, the reconciliation job re-checks payments stuck in
   `CREATED`/`PROCESSING` and refunds still `pending` against Stripe every
   `PAYMENT_RECONCILE_INTERVAL_MINUTES`.

## Admin recovery

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/admin/webhook-events?status=DEAD_LETTER` | What needs attention (also `FAILED`, ...) |
| `POST /api/v1/admin/webhook-events/:id/retry` | Requeue a FAILED / DEAD_LETTER event and process it now |
| `POST /api/v1/admin/payments/:bookingId/reconcile` | Re-sync a booking's payment, refunds and deposit from Stripe |

## Endpoints to configure (Stripe sandbox first)

**Platform endpoint** — "Events from your account", secret →
`STRIPE_WEBHOOK_SECRET`:

```
payment_intent.succeeded
payment_intent.processing
payment_intent.payment_failed
payment_intent.canceled
payment_intent.amount_capturable_updated
refund.created
refund.updated
refund.failed
charge.dispute.created
charge.dispute.updated
charge.dispute.closed
charge.dispute.funds_withdrawn
charge.dispute.funds_reinstated
```

**Connect endpoint** — "Events from connected accounts", same URL, secret
→ `STRIPE_CONNECT_WEBHOOK_SECRET`:

```
account.updated
```

### Local testing with the Stripe CLI (sandbox keys only)

```bash
stripe listen \
  --events payment_intent.succeeded,payment_intent.processing,payment_intent.payment_failed,payment_intent.canceled,payment_intent.amount_capturable_updated,refund.created,refund.updated,refund.failed,charge.dispute.created,charge.dispute.updated,charge.dispute.closed,charge.dispute.funds_withdrawn,charge.dispute.funds_reinstated,account.updated \
  --forward-to localhost:3000/api/v1/payments/webhook \
  --forward-connect-to localhost:3000/api/v1/payments/webhook
```

`stripe listen` prints one `whsec_...` secret used for both forwards — put
it in `STRIPE_WEBHOOK_SECRET` and leave `STRIPE_CONNECT_WEBHOOK_SECRET`
empty.
