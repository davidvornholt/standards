import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-error-in-place-of-data';
const FILE = 'apps/web/src/a.tsx';

describe('errors shown in place of loaded data', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const A = () => { if (query.isError) { return <p>x</p>; } return <b />; };',
      'export const A = () => { const { isError } = useQuery(o); if (isError) { return null; } return <b />; };',
      'export const A = () => (notesQuery.isError ? <p>x</p> : <List />);',
      'export const A = () => { const people = useQuery(o); if (people.isError) { return <p>x</p>; } return <b />; };',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'export const A = () => { if (query.isError && query.data === undefined) { return <p>x</p>; } return <b />; };',
      'export const A = () => <div>{query.isError ? <p>x</p> : null}<List /></div>;',
      'export const A = () => { if (query.data) { return <List />; } if (query.isError) { return <p>x</p>; } return <b />; };',
      'export const A = () => (mutation.isError ? <p>x</p> : <List />);',
      "export const a = query.isError ? 'x' : 'y';",
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
