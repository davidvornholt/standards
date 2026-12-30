// Sorts this package's tests by whether they can read the repository outside
// the package. See scripts/run-tests.ts.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export type TestGroup = 'package' | 'repository';

// The test files that `bun test` finds by itself.
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/u;
// A module that knows where it lies and climbs two directories anywhere, which
// leaves the package from src and scripts. It needn't be one path expression,
// so a module that only mentions such a path counts too. That costs a rerun,
// while missing one would let a stale result pass.
const KNOWS_ITS_PLACE =
  /\bimport\.meta\.(?:dir|dirname|file|filename|path|url)\b|\bprocess\.cwd\(/u;
const CLIMBS_TWICE = /\.\.(?:\/|['"`]\s*,\s*['"`])\.\./u;
// The specifier of each relative import, re-export and dynamic import.
const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*['"](?<path>\.[^'"]+)['"]/gu;

const sourceFile = (from: string, specifier: string): string | null => {
  const path = join(dirname(from), specifier);
  return (
    [path, `${path}.ts`].find(
      (candidate) => candidate.endsWith('.ts') && existsSync(candidate),
    ) ?? null
  );
};

// Whether a module or one that it imports reads outside the package.
const readsRepository = (
  root: string,
  file: string,
  seen: Set<string>,
): boolean => {
  if (seen.has(file)) {
    return false;
  }
  seen.add(file);
  if (relative(root, file).startsWith('..')) {
    return true;
  }
  const source = readFileSync(file, 'utf8');
  return (
    (KNOWS_ITS_PLACE.test(source) && CLIMBS_TWICE.test(source)) ||
    [...source.matchAll(RELATIVE_IMPORT)]
      .map((match) => match.groups?.path ?? '')
      .some((path) => {
        const imported = sourceFile(file, path);
        return imported !== null && readsRepository(root, imported, seen);
      })
  );
};

// Every test file below the package's root, by its path from there.
export const testFiles = (
  root: string,
): Record<TestGroup, ReadonlyArray<string>> => {
  const tests = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(
      (path) =>
        TEST_FILE.test(path) && !path.split('/').includes('node_modules'),
    )
    .sort((a, b) => a.localeCompare(b));
  const repository = new Set(
    tests.filter((path) => readsRepository(root, join(root, path), new Set())),
  );
  return {
    package: tests.filter((path) => !repository.has(path)),
    repository: [...repository],
  };
};
