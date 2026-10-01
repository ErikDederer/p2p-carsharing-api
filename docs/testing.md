# Testing

| Command | What it runs | Needs a database |
|---|---|---|
| `npm test` | Unit tests (`src/**/*.spec.ts`), everything mocked | no |
| `npm run test:int` | Integration tests (`test/integration/*.int-spec.ts`) against real PostgreSQL | yes |
| `npm run lint:check` | ESLint + Prettier, reports only (CI) | no |

## Integration tests

They exercise what mocks can't: the `bookings_no_overlap` exclusion
constraint, concurrent confirmations, and the migrations themselves
(`prisma migrate deploy` runs before the suite).

1. Create `.env.test.local` in the repo root (git-ignored):

   ```
   TEST_DATABASE_URL=postgresql://<user>:<password>@<host>:5432/postgres?schema=test
   ```

   - Use a **session** connection (Supabase: *Session pooler*, port 5432, or
     the direct connection). The transaction pooler (port 6543) breaks
     migrations and concurrency tests.
   - `?schema=test` is required. The tests **TRUNCATE every table in that
     schema**, so it must never hold real data.

2. `npm run test:int`

### Safety guards (`test/integration/test-database.ts`)

The suite refuses to start when:

- `TEST_DATABASE_URL` is missing;
- it has no `?schema=` or selects `public`;
- it is identical to `DATABASE_URL` in `.env`, or targets the same schema
  as the app.

Raw SQL in tests (TRUNCATE) is always qualified with the test schema.

## CI

`.github/workflows/ci.yml` starts a throwaway `postgres:17` service and
runs lint, type check, unit tests, migrations + integration tests, and the
build. No Supabase credentials are needed in CI.
