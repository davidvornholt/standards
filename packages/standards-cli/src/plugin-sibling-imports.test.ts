import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-sibling-feature-imports';
const FILE = 'apps/web/src/features/a/x.ts';

describe('sibling feature imports', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      ['apps/web/src/features/a/x.ts', "export { b } from '../b/y';"],
      ['apps/web/src/features/a/one/x.ts', "export { b } from '../../b/y';"],
      [
        'apps/web/src/features/a/1/2/3/4/5/6/x.tsx',
        "export { b } from '../../../../../../../b/y';",
      ],
      ['apps/web/src/features/a/x.ts', "export { b } from '@/features/b/y';"],
      ['apps/web/src/features/a/x.ts', "export { b } from '#/features/b';"],
      ['apps/web/src/features/a/x.ts', "import type { B } from '../b/y';"],
      ['apps/web/src/features/a/x.ts', "export const b = import('../b/y');"],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      ['apps/web/src/features/a/x.ts', "export { b } from './b/y';"],
      ['apps/web/src/features/a/one/x.ts', "export { b } from '../b/y';"],
      ['apps/web/src/features/a/one/x.ts', "export { b } from '../../a/y';"],
      ['apps/web/src/features/a/x.ts', "export { b } from '@/features/a/y';"],
      ['apps/web/src/features/a/x.ts', "export { b } from '../../shared/y';"],
      ['apps/web/src/features/a/x.ts', "export { b } from '@app/features/b';"],
      ['apps/web/src/app/x.ts', "export { b } from '../features/b/y';"],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
