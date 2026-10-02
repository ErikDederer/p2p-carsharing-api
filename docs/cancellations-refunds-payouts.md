# Cancellations, refunds and payouts

All amounts are integer cents.

## Who cancels decides the rules

| Initiator | Refund to renter | Forfeited fee |
|---|---|---|
| Renter | per the cancellation policy **snapshotted on the booking** (FLEXIBLE / MODERATE / STRICT, see `src/payments/cancellation-policy.ts`) | split owner/platform by `CANCELLATION_FEE_OWNER_SHARE_BPS` |
| Owner | 100 % | none — the renter is never penalised (penalising the owner is an open product question) |
| Admin / system (payment timeout) | 100 % | none |

The deposit is always released/refunded on cancellation (see `docs/deposits.md`).
Only `PENDING` / `CONFIRMED` bookings can be cancelled by renter or owner.

## How a cancellation is executed

1. One DB transaction claims the cancellation (`PENDING|CONFIRMED -> CANCELLED`,
   `cancelledBy`, `cancelledAt`) — concurrent or repeated cancels can't run twice —
   and records every money consequence:
   - a `Refund` row with status `requested` (before Stripe is called),
   - the owner's share as a `TransferRecord` (`kind = CANCELLATION_FEE`, `PENDING`)
     plus the ledger entry — the share is **owed to the owner from now on**, it is
     never re-booked as platform revenue if the transfer fails.
2. After commit:
   - `RefundsProcessor` submits the refund (idempotency key = refund row id; after a
     crash it first looks the refund up at Stripe by metadata). Failures stay
     `requested` and are retried with backoff.
   - A payment still in progress (`CREATED`/`FAILED`/`PROCESSING`) is cancelled at
     Stripe. If it can't be (already processing/succeeded) and later succeeds, the
     webhook refunds it in full automatically (`paid_after_cancellation`).
   - The payout job pays the owner's cancellation-fee share.

## Refund status

`Refund.status`: `requested` (not yet at Stripe) → Stripe's own status
(`pending`, `requires_action`, `succeeded`, `failed`, `canceled`), updated by webhooks
and the reconciliation job. **A refund is only done when it is `succeeded`.** A
`failed`/`canceled` refund reverses its ledger entry and raises an ALERT in the logs
(the renter's card could not be refunded — needs a human).

`Payment.status` `REFUNDED` / `PARTIALLY_REFUNDED` means "refund decided"; check the
refund rows for completion.

## Payouts

- New payouts: `HELD` payments past `disputeWindowEndsAt` without a transfer yet.
- Retries: `PENDING`/`FAILED` transfers whose `nextAttemptAt` has come, plus
  `PROCESSING` transfers older than 10 min (worker died) — those are first looked up
  at Stripe (`transfer_group = bookingId`) so a transfer is never made twice.
- Selected separately, so rows waiting on backoff or in `DEAD_LETTER` never block
  the queue.
- A rental payout is paused while the payment is `ON_HOLD` (admin hold or bank
  dispute). Owners without an active `transfers` capability are retried later.

| Admin endpoint | Purpose |
|---|---|
| `GET /api/v1/admin/payouts/problems` | failed / dead / stuck transfers with `lastError` and the amount still owed |
| `POST /api/v1/admin/payouts/:bookingId/retry` | requeue a FAILED / DEAD_LETTER transfer with a fresh retry budget |
| `PATCH /api/v1/admin/payouts/:bookingId/hold` / `release` | freeze / unfreeze a payout |
