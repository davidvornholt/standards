import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Workspace } from './structure-workspace';

// The folders drizzle-kit writes to in these repositories. It names a
// migration `<name>.sql` or, since 1.0, `<name>/migration.sql`.
const MIGRATION_DIRECTORIES = ['drizzle', 'migrations'];
const COMMENT = /--[^\n]*|\/\*[\s\S]*?\*\//gu;
// Each pattern reads the table name as written, such as `"public"."jobs"`.
const ALTER_TABLE =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?<table>\S+)\s(?<actions>[\s\S]*)$/iu;
const EMPTY_TABLE =
  /^\s*(?:CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?)(?<table>[^\s(]+)/iu;
const NEXT_ACTION = /,\s*(?=(?:ADD|ALTER|DROP)\s)/iu;
const ADD_COLUMN =
  /^\s*ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(?<column>\S+)\s(?<definition>[\s\S]*)$/iu;
const REQUIRED = /\b(?:NOT\s+NULL|PRIMARY\s+KEY)\b/iu;
const FILLED = /\b(?:DEFAULT|GENERATED|(?:small|big)?serial)\b/iu;

// The required columns a migration adds without a value for existing rows, as
// `<table>.<column>`. A table that the same migration creates or truncates has
// no rows.
export const unfilledRequiredColumns = (sql: string): ReadonlyArray<string> => {
  const emptyTables = new Set<string>();
  return sql
    .replace(COMMENT, '')
    .split(';')
    .flatMap((statement) => {
      const emptied = statement.match(EMPTY_TABLE)?.groups?.table;
      if (emptied !== undefined) {
        emptyTables.add(emptied);
      }
      const { table = '', actions = '' } =
        statement.match(ALTER_TABLE)?.groups ?? {};
      return emptyTables.has(table)
        ? []
        : actions.split(NEXT_ACTION).flatMap((action) => {
            const { column, definition = '' } =
              action.match(ADD_COLUMN)?.groups ?? {};
            return column !== undefined &&
              REQUIRED.test(definition) &&
              !FILLED.test(definition)
              ? [`${table}.${column}`.replaceAll('"', '')]
              : [];
          });
    });
};

const migrationFiles = async (
  workspace: Workspace,
): Promise<ReadonlyArray<string>> => {
  const listed = await Promise.all(
    MIGRATION_DIRECTORIES.map(async (directory) => {
      const path = join(workspace.dir, directory);
      const entries = existsSync(path)
        ? await readdir(path, { withFileTypes: true })
        : [];
      return entries.flatMap((entry) => {
        if (entry.isFile() && entry.name.endsWith('.sql')) {
          return [`${directory}/${entry.name}`];
        }
        const nested = `${directory}/${entry.name}/migration.sql`;
        return entry.isDirectory() && existsSync(join(workspace.dir, nested))
          ? [nested]
          : [];
      });
    }),
  );
  return listed.flat().sort();
};

// The database refuses such a column once the table has rows. The migration
// then passes in development and CI, whose tables are empty, and fails in
// production.
export const collectMigrationProblems = async (
  workspaces: ReadonlyArray<Workspace>,
): Promise<ReadonlyArray<string>> => {
  const problems = await Promise.all(
    workspaces.map(async (workspace) => {
      const files = await migrationFiles(workspace);
      const columns = await Promise.all(
        files.map(async (file) =>
          unfilledRequiredColumns(
            await readFile(join(workspace.dir, file), 'utf8'),
          ).map(
            (column) =>
              `${workspace.rel}/${file}: required column ${column} has no value for existing rows, so the migration fails on a table that has any; give it a default, and drop the default in the next migration if new rows must state a value`,
          ),
        ),
      );
      return columns.flat();
    }),
  );
  return problems.flat();
};
