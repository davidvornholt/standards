import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-process-time-zone';
const FILE = 'apps/web/src/a.ts';

describe('dates in the time zone of the process', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      "export const a = new Intl.DateTimeFormat('de-DE');",
      "export const a = new Intl.DateTimeFormat('de-DE', { day: 'numeric' });",
      "export const a = date.toLocaleDateString('de-DE', options);",
      'export const a = date.getHours();',
      'export const a = date.getMinutes();',
      'date.setDate(4);',
      'date.setHours(0, 0, 0, 0);',
      'export const a = new Date(2026, 0, 1);',
      'export const a = new Date().toISOString().slice(0, 10);',
      "export const a = new Date().toISOString().split('T')[0];",
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      "export const a = new Intl.DateTimeFormat('de-DE', { day: 'numeric', timeZone });",
      "export const a = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin' });",
      'export const a = date.getUTCHours();',
      'export const a = new Date(value);',
      'export const a = new Date().toISOString();',
      'export const a = new Date().toISOString().slice(11, 19);',
      "export const a = count.toLocaleString('de-DE');",
      ['apps/web/src/a.test.ts', 'export const a = date.getHours();'],
      ['packages/a/src/a.ts', 'export const a = date.getHours();'],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
