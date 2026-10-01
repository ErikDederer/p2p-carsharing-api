import { splitSchemaFromUrl } from 'prisma/prisma.service';

describe('splitSchemaFromUrl', () => {
  it('moves ?schema= out of the connection string', () => {
    expect(
      splitSchemaFromUrl(
        'postgresql://u:p@db.example:5432/postgres?schema=test',
      ),
    ).toEqual({
      connectionString: 'postgresql://u:p@db.example:5432/postgres',
      schema: 'test',
    });
  });

  it('keeps other parameters', () => {
    const { connectionString, schema } = splitSchemaFromUrl(
      'postgresql://u:p@h/db?sslmode=require&schema=test',
    );
    expect(schema).toBe('test');
    expect(connectionString).toBe('postgresql://u:p@h/db?sslmode=require');
  });

  it('leaves a URL without schema untouched', () => {
    expect(splitSchemaFromUrl('postgresql://u:p@h:5432/db')).toEqual({
      connectionString: 'postgresql://u:p@h:5432/db',
      schema: undefined,
    });
  });
});
