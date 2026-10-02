# Applying migrations

Schema changes only ever go through Prisma migrations (`prisma/migrations`).
Never edit a database by hand.

## dev / staging (after the PR is merged into `dev`)

1. **Back up** (Supabase: Database → Backups, or `pg_dump`).
2. Pre-check for data the new constraints would reject — both queries must
   return 0 rows, otherwise resolve those bookings first (the migration
   aborts with `bookings_no_overlap: N pair(s) ...` instead of half-applying):

   ```sql
   -- overlapping active bookings of the same car
   SELECT a.id, b.id FROM bookings a JOIN bookings b
     ON a.car_id = b.car_id AND a.id < b.id
    AND a.booking_status IN ('CONFIRMED') AND b.booking_status IN ('CONFIRMED')
    AND tsrange(a.start_at, a.end_at, '[)') && tsrange(b.start_at, b.end_at, '[)');

   -- inverted date ranges
   SELECT id FROM bookings WHERE end_at <= start_at;
   ```

3. Apply, with `DATABASE_URL` pointing at that environment (session
   connection, port 5432 — not the transaction pooler):

   ```bash
   npx prisma migrate deploy
   ```

4. Restart the API so the regenerated client and new jobs are loaded.

## production

Only as part of a release from `dev` to `main`, with a backup, the same
pre-checks, and `prisma migrate deploy`. Not done from feature branches.

## Supabase: every new table needs RLS

Supabase exposes tables through its Data API to anyone holding the public
anon key. Each migration that creates a table must also run
`ALTER TABLE "<table>" ENABLE ROW LEVEL SECURITY;` (no policies — the API
connects as the table owner and is unaffected). Check after migrating:
Supabase → Advisors → Security (`rls_disabled_in_public` must be empty).

## Notes per migration

| Migration | What it needs to know |
|---|---|
| `20261001120000_booking_status_handover_values` | Adds enum values only. Separate file because PostgreSQL can't use a new enum value in the same transaction. |
| `20261001120100_booking_terms_and_overlap_guard` | Creates `btree_gist` in schema `extensions` (Supabase default). Backfills the cents/policy snapshot for existing bookings from their Decimal columns and the current car. Existing `CONFIRMED` bookings get no `payment_due_at`, so the expiry job never touches them. |
| `20261002100000_enable_rls_on_all_tables` | Enables RLS (no policies) on all tables so the Supabase Data API can't read or write them; the backend is the table owner and is not affected. |
