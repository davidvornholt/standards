import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-unasserted-accessibility-scan';
const FILE = 'src/a.ts';

describe('accessibility scans without an assertion', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'await scanWcag22AaViolations(page);',
      'scanWcag22AaViolations(page);',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'expect(await scanWcag22AaViolations(page)).toEqual([]);',
      'export const violations = await scanWcag22AaViolations(page);',
      'export const scan = () => scanWcag22AaViolations(page);',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
