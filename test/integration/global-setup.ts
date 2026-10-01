import { execSync } from 'child_process';
import { resolveTestDatabase } from './test-database';

// Applies all Prisma migrations to the test schema before the suite —
// exactly what `prisma migrate deploy` will later do on dev/prod, so the
// migrations themselves are verified too.
export default function globalSetup() {
  const { url } = resolveTestDatabase();
  execSync('npx prisma migrate deploy', {
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url },
  });
}
