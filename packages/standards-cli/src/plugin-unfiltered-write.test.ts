import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-unfiltered-write';
const FILE = 'packages/db/src/a.ts';

describe('writes to every row of a table', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'await db.delete(notes);',
      'await db.delete(notes).returning();',
      'await db.delete(notes).where(undefined);',
      'await tx.update(notes).set({ done: true });',
      'await this.db.update(notes).set({ done: true }).returning();',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'await db.delete(notes).where(eq(notes.id, id));',
      'await tx.update(notes).set({ done: true }).where(eq(notes.id, id));',
      'await db.update(notes).set({ done: true }).from(people).where(match);',
      'seen.delete(id);',
      'hash.update(text);',
      ['packages/db/src/a.test.ts', 'await db.delete(notes);'],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
