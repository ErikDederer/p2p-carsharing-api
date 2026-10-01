# Deposit (Kaution)

Amounts are integer cents. The deposit amount is the booking snapshot
`depositAmountCents` (not the current listing).

## Lifecycle

```
             (renter confirms card)        (rental done + hold window / cancel)
PENDING ───────────────► AUTHORIZED ─────────────────────► RELEASED
   │  └──declined──► FAILED ──retry──┘        │
   │                                          └─admin claim─► CAPTURED (rest returned)
   │  (CHARGE_AND_REFUND)
   └──────────────────► CHARGED ──────────────────────────► REFUNDED
                                              └─admin claim─► CAPTURED
PENDING/FAILED ──booking cancelled──► CANCELED
AUTHORIZED ──hold lapsed at Stripe──► EXPIRED   (renter can place a new one before pickup)
```

- `AUTHORIZED` / `CHARGED` are only set from Stripe's confirmed state
  (webhook / reconciliation), never at creation.
- Strategy: `AUTH_HOLD` (manual capture) when the hold can last from now
  until the end of the payout hold window (`STRIPE_STANDARD_AUTH_MAX_DAYS`,
  or `DEPOSIT_MAX_HOLD_DAYS` with extended auth); otherwise
  `CHARGE_AND_REFUND` (charged now, refunded in full later).
- The real authorization expiry from Stripe is stored as
  `authorizationExpiresAt`.

## Release

- Cancellation (renter, owner, payment timeout): released immediately.
- Completed rental: at the end of the payout hold window
  (`PAYOUT_HOLD_HOURS` after return) — scheduled on the deposit itself,
  independent of the owner payout.
- `DepositReleaseService` retries failures with backoff and never gives up;
  past `DEPOSIT_RELEASE_MAX_ATTEMPTS` it logs an ALERT. A refund that Stripe
  later reports as failed re-opens the release.
- Deposits whose rental Payment is `ON_HOLD` (admin hold or bank dispute)
  are not released until an admin decides.

## Damage claim (admin only)

1. `PATCH /api/v1/admin/payouts/:bookingId/hold` — freezes payout and deposit release.
2. `PATCH /api/v1/admin/deposits/:bookingId/capture` `{ "amount": 5000, "reason": "..." }`
   — only for `IN_PROGRESS` / `COMPLETED` bookings, 1..deposit cents, reason
   required; the rest is returned; audited in `deposit_actions` with the
   admin id.
3. Or `POST /api/v1/admin/deposits/:bookingId/release` to drop the claim.

`GET /api/v1/admin/deposits/problems` lists deposits with failing releases
or expired holds.

## Frontend contract

`POST /api/v1/payments/checkout` → `{ payment, deposit }` and
`POST /api/v1/payments/deposit` `{ bookingId }` → `deposit`:

| Field | Meaning |
|---|---|
| `deposit: null` | booking has no deposit |
| `status: "SCHEDULED"`, `opensAt` | too early — call `POST /payments/deposit` again after `opensAt` |
| `status: "PENDING"` / `"FAILED"`, `clientSecret` | confirm with Stripe.js (`stripe.confirmPayment` / `confirmCardPayment`) |
| `status: "AUTHORIZED"` / `"CHARGED"`, `clientSecret: null` | secured — nothing to do |
| `amount`, `currency` | cents, `eur` |
| `holdStrategy` | `AUTH_HOLD` (hold) or `CHARGE_AND_REFUND` (charged, refunded later) |

After confirming, poll `GET /api/v1/bookings/:id` (`deposit.status`) until
it leaves `PENDING`. The owner can only record the handover
(`PATCH /bookings/:id/pickup`) once the deposit is `AUTHORIZED` or `CHARGED`
(`BOOKING_DEPOSIT_MISSING` otherwise).
