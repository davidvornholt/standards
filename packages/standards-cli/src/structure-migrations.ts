import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Workspace } from './structure-workspace';

// The folders drizzle-kit writes to in these repositories. It names a
// migration `<name>.sql` or, since 1.0, `<name>/migration.sql`.
const MIGRATION_DIRECTORIES = ['drizzle', 'migrations'];
// Comments and quoted text, matched in one pass because either may contain the
// other's delimiters.
const COMMENT_OR_TEXT =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|(?<tag>\$\w*\$)[\s\S]*?\k<tag>/gu;
const INNERMOST_PARENTHESES = /\([^()]*\)/gu;
const ALTER_TABLE =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?<table>\S+)\s(?<actions>[\s\S]*)$/iu;
const EMPTIED_TABLES =
  /^\s*(?:CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|TRUNCATE\s+(?:TABLE\s+)?|DELETE\s+FROM\s+(?![\s\S]*\bWHERE\b))(?<tables>[\s\S]+)$/iu;
const FILLED_TABLE = /\bINSERT\s+INTO\s+(?<table>\S+)/iu;
const ADD_COLUMN =
  /^\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\s)(?<column>\S+)\s(?<definition>[\s\S]*)$/iu;
const REQUIRED = /\b(?:NOT\s+NULL|PRIMARY\s+KEY)\b/iu;
const FILLED =
  /(?<!"|\bSET\s+)\bDEFAULT\b(?!\s+NULL\b)|\bGENERATED\b|\b(?:small|big)?serial[248]?\b/iu;

const PUBLIC_SCHEMA = /^public\./u;
const ONLY = /^\s*ONLY\s/iu;
const WHITESPACE = /\s/u;

const withoutParentheses = (sql: string): string => {
  const shorter = sql.replace(INNERMOST_PARENTHESES, ' ');
  return shorter === sql ? sql : withoutParentheses(shorter);
};

// Generated and handwritten statements may write the same table differently.
const tableKey = (table: string): string =>
  table.replaceAll('"', '').toLowerCase().replace(PUBLIC_SCHEMA, '');

// The required columns a migration adds without a value for existing rows, as
// `<table>.<column>`.
export const unfilledRequiredColumns = (sql: string): ReadonlyArray<string> => {
  const emptyTables = new Set<string>();
  return withoutParentheses(sql.replace(COMMENT_OR_TEXT, ' '))
    .split(';')
    .flatMap((statement) => {
      const emptied = statement.match(EMPTIED_TABLES)?.groups?.tables ?? '';
      for (const table of emptied.split(',')) {
        const [name = ''] = table.replace(ONLY, '').trim().split(WHITESPACE);
        emptyTables.add(tableKey(name));
      }
      const filled = statement.match(FILLED_TABLE)?.groups?.table ?? '';
      emptyTables.delete(tableKey(filled));
      const { table = '', actions = '' } =
        statement.match(ALTER_TABLE)?.groups ?? {};
      return emptyTables.has(tableKey(table))
        ? []
        : actions.split(',').flatMap((action) => {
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
