import { resolveTestDatabase } from './test-database';

// Runs in every test worker before any module is imported, so
// PrismaService picks up the test schema instead of the app database.
process.env.DATABASE_URL = resolveTestDatabase().url;
