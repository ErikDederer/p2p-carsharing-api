import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'dotenv';

const ROOT = join(__dirname, '..', '..');

// Integration tests TRUNCATE tables. These guards make sure they can only
// ever run against a dedicated, explicitly named non-public schema, and
// never against the database configured for the running app in .env.
export function resolveTestDatabase(): { url: string; schema: string } {
  const localFile = join(ROOT, '.env.test.local');
  const local = existsSync(localFile)
    ? parse(readFileSync(localFile))
    : ({} as Record<string, string>);
  const url = process.env.TEST_DATABASE_URL ?? local.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL is not set (put it in .env.test.local, see docs/testing.md)',
    );
  }

  const schema = new URL(url).searchParams.get('schema');
  if (!schema || schema === 'public') {
    throw new Error(
      'TEST_DATABASE_URL must select a dedicated schema, e.g. ?schema=test — refusing to run against "public"',
    );
  }

  // Same server and database as the app is acceptable (e.g. one Supabase
  // project) only because the schema differs; the app's own schema
  // (default "public") must never be the test target.
  const appEnvFile = join(ROOT, '.env');
  const appUrl = existsSync(appEnvFile)
    ? parse(readFileSync(appEnvFile)).DATABASE_URL
    : undefined;
  if (appUrl) {
    const appSchema = new URL(appUrl).searchParams.get('schema') ?? 'public';
    if (appUrl === url || appSchema === schema) {
      throw new Error(
        `TEST_DATABASE_URL points at the app's schema "${appSchema}" from .env — refusing to run`,
      );
    }
  }

  return { url, schema };
}
