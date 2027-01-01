import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-unlogged-recovery';
const FILE = 'apps/web/src/features/a/services/a.ts';

describe('failures replaced without a log', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const a = work.pipe(Effect.catch(() => Effect.succeed(null)));',
      "export const a = work.pipe(Effect.catchTag('X', () => Effect.void));",
      'export const a = work.pipe(Effect.orElseSucceed(() => []));',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'export const a = work.pipe(Effect.tapCause(Effect.logWarning), Effect.orElseSucceed(() => []));',
      'export const a = work.pipe(Effect.catch((error) => Effect.logWarning(error)));',
      "export const a = work.pipe(Effect.catchTag('X', () => Effect.succeedNone));",
      [
        'apps/web/src/features/a/a.ts',
        'export const a = work.pipe(Effect.orElseSucceed(() => []));',
      ],
      [
        'apps/web/src/features/a/services/a.test.ts',
        'export const a = work.pipe(Effect.orElseSucceed(() => []));',
      ],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
