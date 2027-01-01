import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-pool-without-error-handler';
const FILE = 'packages/db/src/a.ts';

describe('Postgres pools without an error listener', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const pool = new Pool({ connectionString });',
      'export const pool = new pg.Pool(options);',
      "export const pool = new Pool({ connectionString });\nserver.on('error', report);",
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      "export const pool = new Pool({ connectionString });\npool.on('error', report);",
      ['packages/db/src/a.test.ts', 'export const pool = new Pool({});'],
      ['packages/db/scripts/a.ts', 'export const pool = new Pool({});'],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
