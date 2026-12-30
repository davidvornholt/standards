import { afterEach, expect, it } from 'bun:test';
import { cleanupTmpDirs, mkTmp, write } from './cli-test-support';
import { testFiles } from './test-groups';

afterEach(cleanupTmpDirs);

it('puts a test in the repository group when a module it loads leaves the package', () => {
  const root = mkTmp('test-groups-');
  const files = {
    'plain.test.ts': "import './helper';\nimport 'node:fs';",
    'helper.ts':
      "const cli = join(import.meta.dir, 'cli.ts');\nconst up = '../../etc';",
    'reads.test.ts':
      "const root = join(\n  import.meta.dir,\n  '../../..',\n);",
    'url.test.ts': "const file = new URL('../../../x', import.meta.url);",
    'indirect.test.ts': "import { a } from './middle';\na();",
    'middle.ts': "export { a } from './root.ts';",
    'root.ts': "export const a = () => join(import.meta.dir, '../..');",
    'lazy.test.ts': "await import('./root');",
    'outside.test.ts': "import { b } from '../../outside';\nb();",
  };
  for (const [name, content] of Object.entries(files)) {
    write(root, `packages/cli/src/${name}`, content);
  }
  write(root, 'packages/outside.ts', 'export const b = 1;');

  expect(testFiles(`${root}/packages/cli/src`, Object.keys(files))).toEqual({
    package: ['plain.test.ts'],
    repository: [
      'indirect.test.ts',
      'lazy.test.ts',
      'outside.test.ts',
      'reads.test.ts',
      'url.test.ts',
    ],
  });
});
