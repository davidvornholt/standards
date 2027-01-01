import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'bun/no-restricted-text';
const FILE = 'src/a.tsx';

describe('Tailwind palette classes', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const A = () => <p className="p-2 text-blue-400">a</p>;',
      // eslint-disable-next-line no-template-curly-in-string -- the fixture's own template literal.
      'export const a = (b: string) => `hover:bg-red-50/50 ${b}`;',
      "export const a = ['p-2', 'dark:!border-x-zinc-950'];",
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      "export const a = 'bg-surface text-primary-400 size-400';",
      "export const a = 'my-text-blue-400 text-blue-4000 text-blue-ish';",
      ['src/a.test.tsx', "export const a = 'text-blue-400';"],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
