import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-open-server-function';
const FILE = 'apps/web/src/features/a/a.ts';

describe('server functions without a session check', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const load = createServerFn().handler(read);',
      "export const save = createServerFn({ method: 'POST' }).validator(parse).handler(write);",
      'export const load = createServerFn().middleware([timing]).handler(read);',
      'export const load = createServerFn().middleware([timing]).handler(() => ({ sessionRequired: true }));',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'export const load = createServerFn().middleware([sessionRequired]).handler(read);',
      'export const load = createServerFn().middleware([timing, sessionRequired]).handler(read);',
      [
        'apps/web/src/shared/auth/a.ts',
        'export const load = createServerFn().handler(read);',
      ],
      [
        'apps/web/src/a.test.ts',
        'export const load = createServerFn().handler(read);',
      ],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
