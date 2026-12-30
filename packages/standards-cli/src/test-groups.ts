// Sorts this package's tests by whether they can read the repository outside
// the package. See scripts/run-tests.ts.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export type TestGroup = 'package' | 'repository';

const TEST_FILE = /\.test\.ts$/u;
// A path built from the module's own location that climbs two directories. The
// modules lie in src, so it leaves the package.
const CLIMBS_OUT =
  /import\.meta\.(?:dir|dirname|url|path)\b[^;]*?\.\.\/\.\.|\bnew URL\(\s*['"`]\.\.\/\.\.[^;]*?import\.meta\b/u;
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
    CLIMBS_OUT.test(source) ||
    [...source.matchAll(RELATIVE_IMPORT)]
      .map((match) => match.groups?.path ?? '')
      .some((path) => {
        const imported = sourceFile(file, path);
        return imported !== null && readsRepository(root, imported, seen);
      })
  );
};

export const testFiles = (
  root: string,
  names: ReadonlyArray<string>,
): Record<TestGroup, ReadonlyArray<string>> => {
  const tests = names
    .filter((name) => TEST_FILE.test(name))
    .sort((a, b) => a.localeCompare(b));
  const repository = new Set(
    tests.filter((name) => readsRepository(root, join(root, name), new Set())),
  );
  return {
    package: tests.filter((name) => !repository.has(name)),
    repository: [...repository],
  };
};
