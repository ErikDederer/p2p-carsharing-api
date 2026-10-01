import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

// `?schema=` in DATABASE_URL is understood by Prisma Migrate but not by the
// pg driver adapter, so it is moved from the URL into the adapter option —
// e.g. integration tests run against `...?schema=test` and must never touch
// the tables in `public`.
export function splitSchemaFromUrl(databaseUrl: string): {
  connectionString: string;
  schema?: string;
} {
  const url = new URL(databaseUrl);
  const schema = url.searchParams.get('schema') ?? undefined;
  url.searchParams.delete('schema');
  return { connectionString: url.toString(), schema };
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    const { connectionString, schema } = splitSchemaFromUrl(
      process.env.DATABASE_URL!,
    );
    const adapter = new PrismaPg(
      { connectionString },
      schema ? { schema } : undefined,
    );
    super({ adapter });
  }
  async onModuleInit() {
    await this.$connect();
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
