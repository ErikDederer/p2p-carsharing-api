-- Supabase exposes every table in the API schema through its Data API
-- (PostgREST) to the `anon` / `authenticated` roles — reachable with the
-- public anon key. This backend is the only client of the database and
-- connects as the table owner, which RLS does not restrict. Enabling RLS
-- without any policy therefore denies all Data API access while the
-- NestJS API keeps working unchanged.
--
-- Plain PostgreSQL (CI) accepts the same statements. Every new table must
-- get the same line in its own migration (see docs/migrations.md).
-- Applies to the current schema, so the integration-test schema is
-- covered too.

ALTER TABLE "_prisma_migrations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "refresh_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "auth_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cars" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "car_photos" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "slots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bookings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "stripe_accounts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "refunds" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "deposits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "deposit_actions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "transfer_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ledger_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhook_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;
