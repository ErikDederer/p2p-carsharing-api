# API contract for the frontend (lunar-carsharing-app)

Base path `/api/v1`. Auth: `Authorization: Bearer <accessToken>`.
**Money is always integer cents** (`…Cents`, `amount`, `amountTotal`), currency
`eur`. The Decimal fields `totalPrice` / `depositAmount` on a booking are kept only
for backward compatibility — use `totalPriceCents` / `depositAmountCents`.

## Errors

```json
{ "statusCode": 400, "message": "...", "error": "Bad Request", "code": "BOOKING_DATES_UNAVAILABLE", "details": {} }
```

`code` and `details` are optional; branch on `code`, not on `message`.

| code | When |
|---|---|
| `ACCOUNT_BLOCKED` (403) | any authenticated call / refresh by a blocked user |
| `INVALID_OR_EXPIRED_TOKEN` | reset / verify link already used, replaced or expired |
| `ACCOUNT_HAS_OBLIGATIONS` | `DELETE /users/me`; `details.blockers`: `ACTIVE_BOOKINGS_AS_RENTER`, `ACTIVE_BOOKINGS_AS_OWNER`, `DEPOSIT_NOT_RELEASED`, `REFUND_IN_PROGRESS`, `PAYOUT_PENDING` |
| `CAR_UNAVAILABLE` | listing inactive/deleted or owner blocked |
| `CAR_HAS_ACTIVE_BOOKINGS` | deleting a car with CONFIRMED / IN_PROGRESS bookings |
| `CONNECT_ONBOARDING_INCOMPLETE` | owner can't receive payouts yet → car not bookable |
| `BOOKING_DATES_UNAVAILABLE` | overlap / outside availability / blocked slot |
| `BOOKING_INVALID_STATE` | action not allowed in the current status (also a duplicate request) |
| `BOOKING_NOT_CONFIRMED` | pay / deposit before the owner confirmed |
| `BOOKING_PAYMENT_EXPIRED` | payment deadline (`paymentDueAt`) passed |
| `BOOKING_ALREADY_PAID`, `PAYMENT_STILL_PROCESSING` | checkout repeated after paying |
| `BOOKING_NOT_STARTED` | pickup/complete before the rental start |
| `BOOKING_NOT_PAID` | pickup/complete of an unpaid booking |
| `BOOKING_DEPOSIT_MISSING` | pickup while the deposit isn't secured |
| `DEPOSIT_ALREADY_RESOLVED` | deposit already released/captured |

429 = rate limited (login/register/refresh 10/min, password reset & verify 5/min,
resend verification 3/min, everything else 100/min per IP).

## Session

- `POST /auth/register`, `POST /auth/login` → `{ accessToken, refreshToken, user }`.
  Register also sends a verification e-mail.
- `POST /auth/refresh` `{ refreshToken }` → new pair; **the old refresh token is
  invalid immediately**. Run one refresh at a time per app (single-flight): a second
  concurrent refresh with the same token gets 401; replaying an old token later
  revokes all sessions of the user.
- `POST /auth/logout` `{ refreshToken }`.
- Recommendation (not implemented, needs both sides): move the refresh token to an
  httpOnly, Secure, SameSite cookie instead of JS-readable storage.

## Password reset & e-mail verification

| Endpoint | Body | Notes |
|---|---|---|
| `POST /auth/password/forgot` | `{ email }` | always 202 with the same message |
| `POST /auth/password/reset` | `{ token, password }` | token from `/reset-password?token=…` (30 min, single use); signs out every session |
| `POST /auth/email/verification` | — (auth) | sends a new link, previous one stops working |
| `POST /auth/email/verify` | `{ token }` | token from `/verify-email?token=…` (24 h) |

The frontend needs the pages `/reset-password` and `/verify-email` (base URL
`APP_PUBLIC_URL`).

## Users

- `GET /users/:id` — public profile `{ id, firstName, lastName, avatarUrl, createdAt }`;
  email/phone/isBlocked only for admins or yourself.
- `DELETE /users/me` — refused with `ACCOUNT_HAS_OBLIGATIONS` while anything is
  pending; on success the user's cars are taken offline and sessions revoked.

## Booking lifecycle

```
PENDING ──owner confirm──► CONFIRMED ──owner pickup──► IN_PROGRESS ──owner complete──► COMPLETED
   │                          │  (pay before paymentDueAt)
   ├─ cancel ─► CANCELLED ◄───┘ cancel (renter/owner)
   └─ start passed ─► EXPIRED ◄─ not paid by paymentDueAt
```

- PENDING does **not** hold the dates; CONFIRMED and IN_PROGRESS do (enforced by the
  database). Back-to-back bookings (end == next start) are allowed.
- Repeating confirm / pickup / complete returns the booking unchanged.
- `complete` is also accepted from CONFIRMED once the rental has started.

| Endpoint | Who |
|---|---|
| `POST /bookings` `{ carId, startAt, endAt }` (ISO, future) | renter |
| `GET /bookings/my`, `GET /bookings/incoming`, `GET /bookings/stats`, `GET /bookings/:id` | renter / owner |
| `PATCH /bookings/:id/confirm` | owner |
| `PATCH /bookings/:id/cancel` | renter or owner (PENDING / CONFIRMED only) |
| `PATCH /bookings/:id/pickup` | owner, paid + deposit secured, from `startAt` |
| `PATCH /bookings/:id/complete` | owner |

New booking fields: `currency`, `pricePerDayCents`, `totalPriceCents`,
`depositAmountCents`, `cancellationPolicy` (snapshot), `confirmedAt`, `paymentDueAt`,
`pickedUpAt`, `returnedAt`, `cancelledAt`, `cancelledBy` (`RENTER|OWNER|ADMIN|SYSTEM`),
`cancellationReason`. `GET /bookings/:id` includes `payment` and `deposit`.

## Payment

1. `POST /payments/checkout` `{ bookingId }` → `{ payment: { paymentId, clientSecret,
   amountTotal, currency }, deposit }` (see `docs/deposits.md` for `deposit`).
2. Confirm with Stripe.js using `payment.clientSecret`.
3. Poll `GET /bookings/:id` until `payment.status` is `HELD` (paid). The server learns
   it from Stripe webhooks — **never treat the client-side confirm result as final**.

`payment.status`: `CREATED`, `PROCESSING`, `FAILED` (retry checkout), `CANCELED`,
`HELD` (paid), `ON_HOLD` (payout frozen: dispute/admin), `TRANSFERRED` (owner paid),
`PARTIALLY_REFUNDED`, `REFUNDED` (refund decided — see `payment.refunds[].status`;
done only when `succeeded`).

## Deposit

See `docs/deposits.md`: `SCHEDULED` (+`opensAt`) → `POST /payments/deposit` →
`PENDING`/`FAILED` (confirm `clientSecret`) → `AUTHORIZED`/`CHARGED` → released /
refunded / `CAPTURED`.

## Cancellation outcome

| Who cancels | Renter gets back |
|---|---|
| renter | per the booking's `cancellationPolicy` |
| owner | 100 % |
| system (payment timeout) | 100 % |

Deposit is always returned on cancellation. A payment that completes after the
booking was cancelled/expired is refunded automatically.

## Owner

- `POST /connect/onboarding-link`, `GET /connect/status` (`transfersActive` must be
  true before the car can be booked).
- `GET /payouts` — transfer records incl. `kind` (`RENTAL_PAYOUT` |
  `CANCELLATION_FEE`), `status`, `lastError`, `nextAttemptAt`.

## E-mails the user receives

Booking requested (owner), confirmed (renter, with deadline), paid (both), cancelled
(the other party), expired (renter), refund succeeded/failed (renter), payout problem
(owner), password reset, e-mail verification.
