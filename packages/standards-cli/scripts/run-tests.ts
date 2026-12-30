// Runs one of the package's two groups of tests, so that a change outside the
// package, such as to a skill, reruns only the tests that can read it:
//
// - `package`: tests that read nothing of the repository outside this package.
// - `repository`: tests with a module that does.
//
// A test's group follows from the modules it imports, so nobody has to sort new
// tests by hand.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { testFiles } from '../src/test-groups';

const packageRoot = join(import.meta.dir, '..');
const [, , group] = process.argv;
if (group !== 'package' && group !== 'repository') {
  throw new Error('Usage: bun scripts/run-tests.ts package|repository');
}
const files = testFiles(packageRoot)[group];
if (files.length === 0) {
  throw new Error(`The ${group} group has no tests.`);
}
const { status } = spawnSync(
  'bun',
  ['test', '--parallel', ...files.map((file) => `./${file}`)],
  { cwd: packageRoot, stdio: 'inherit' },
);
process.exitCode = status ?? 1;
