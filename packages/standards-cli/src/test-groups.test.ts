import { afterEach, expect, it } from 'bun:test';
import { cleanupTmpDirs, mkTmp, write } from './cli-test-support';
import { testFiles } from './test-groups';

afterEach(cleanupTmpDirs);

it('puts a test in the repository group when a module it loads leaves the package', () => {
  const root = mkTmp('test-groups-');
  const files = {
    'scripts/plain.test.ts': "import '../src/helper';",
    'src/nested/plain.spec.ts': "import '../helper';\nimport 'node:fs';",
    'src/helper.ts': "const cli = join(import.meta.dir, '../package.json');",
    'src/bare.test.ts': "readFileSync('../../AGENTS.md', 'utf8');",
    'src/data.test.ts': "import list from '../../../list.json';",
    'src/reads.test.ts': "join(\n  import.meta.dir,\n  '../../..',\n);",
    'src/split.test.ts': "join(import.meta.dir, '..', '..', 'x');",
    'src/later.test.ts':
      "const here = import.meta.dirname;\njoin(here, '../..');",
    'src/url.test.ts': "new URL('../../../x', import.meta.url);",
    'src/cwd.test.ts': "join(process.cwd(), '../..');",
    'src/indirect.test.ts': "import { a } from './middle';\na();",
    'src/middle.ts': "export { a } from './root.ts';",
    'src/root.ts': "export const a = join(import.meta.dir, '../..');",
    'src/lazy.test.ts': "await import('./root');",
    'src/outside.test.ts': "import { b } from '../../outside';\nb();",
    'node_modules/dependency/a.test.ts': '',
  };
  for (const [path, content] of Object.entries(files)) {
    write(root, `packages/cli/${path}`, content);
  }
  write(root, 'packages/outside.ts', 'export const b = 1;');

  expect(testFiles(`${root}/packages/cli`)).toEqual({
    package: ['scripts/plain.test.ts', 'src/nested/plain.spec.ts'],
    repository: [
      'src/bare.test.ts',
      'src/cwd.test.ts',
      'src/data.test.ts',
      'src/indirect.test.ts',
      'src/later.test.ts',
      'src/lazy.test.ts',
      'src/outside.test.ts',
      'src/reads.test.ts',
      'src/split.test.ts',
      'src/url.test.ts',
    ],
  });
});
