import { afterEach, describe, expect, it } from 'bun:test';
import { collectMigrationProblems } from './structure-migrations';
import {
  cleanupStructureTmps,
  newStructureTmp,
  writeInto,
} from './structure-test-support';

afterEach(cleanupStructureTmps);

const collect = (files: Record<string, string>) => {
  const dir = newStructureTmp('structure-migrations-');
  for (const [name, content] of Object.entries(files)) {
    writeInto(dir, name, content);
  }
  return collectMigrationProblems([{ rel: 'packages/db', dir, manifest: {} }]);
};

const rejectedIn = async (sql: string) =>
  (await collect({ 'drizzle/0001_a.sql': sql })).length;

describe('required columns in migrations', () => {
  it.each([
    'drizzle/0001_a.sql',
    'drizzle/20260101000000_a/migration.sql',
    'migrations/0001_a.sql',
  ])(
    'names the column a migration in %s adds without a value',
    async (file) => {
      const problems = await collect({
        [file]: 'ALTER TABLE "jobs" ADD COLUMN "owner" text NOT NULL;\n',
      });
      expect(problems).toEqual([
        expect.stringContaining(
          `packages/db/${file}: required column jobs.owner has no value`,
        ),
      ]);
    },
  );

  it.each([
    'ALTER TABLE "a" ADD COLUMN "b" text;--> statement-breakpoint\nALTER TABLE "a" ADD COLUMN "c" text NOT NULL;',
    'ALTER TABLE "a" ADD COLUMN "b" text DEFAULT \'x\', ADD COLUMN "c" text NOT NULL;',
    'CREATE TABLE "x" ("id" text);\nALTER TABLE "a" ADD COLUMN "b" text NOT NULL;',
    'alter table only a add column if not exists b text not null;',
  ])('rejects %s', async (sql) => {
    expect(await rejectedIn(sql)).toBe(1);
  });

  it.each([
    'ALTER TABLE "a" ADD COLUMN "b" text;',
    'ALTER TABLE "a" ADD COLUMN "b" text DEFAULT \'x\' NOT NULL;',
    'ALTER TABLE "a" ADD COLUMN "b" text GENERATED ALWAYS AS (lower("c")) STORED NOT NULL;',
    'ALTER TABLE "a" ADD COLUMN "b" bigserial NOT NULL;',
    'ALTER TABLE "a" ADD COLUMN "b" text;\nUPDATE "a" SET "b" = \'x\';\nALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;',
    'CREATE TABLE "a" ("id" text);\nALTER TABLE "a" ADD COLUMN "b" text NOT NULL;',
    'TRUNCATE TABLE "a";\nALTER TABLE "a" ADD COLUMN "b" text NOT NULL;',
    '-- ALTER TABLE "a" ADD COLUMN "b" text NOT NULL;',
  ])('allows %s', async (sql) => {
    expect(await rejectedIn(sql)).toBe(0);
  });

  it('reports nothing for a workspace without migrations', async () => {
    expect(await collect({ 'src/index.ts': '' })).toEqual([]);
  });
});
