import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-unread-query-error';
const FILE = 'apps/web/src/a.tsx';

describe('query errors nobody reads', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const A = () => { const query = useQuery(o); return <p>{query.data}</p>; };',
      'export const A = () => { const { data } = useQuery(o); return <p>{data}</p>; };',
      'export const A = () => { const query = useQuery(o); return <p>{query.data}</p>; };\nexport const B = () => { const query = useQuery(p); return query.isError ? <p /> : null; };',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'export const A = () => { const query = useQuery(o); return query.isError ? <p /> : <p>{query.data}</p>; };',
      'export const A = () => { const { data, error } = useQuery(o); return <p title={error}>{data}</p>; };',
      'export const A = () => { const query = useQuery(o); return show(query); };',
      'export const useA = () => { const query = useQuery(o); return query; };',
      'export const A = () => { const query = useQuery(o); const { error } = query; return <p title={error} />; };',
      'export const A = () => { const query = useQuery({ ...o, throwOnError: true }); return <p>{query.data}</p>; };',
      'export const A = () => { const query = useQuery(o); return <Panel query={query} />; };',
      'export const A = () => { const query = useQuery(o); return show(query, 1); };',
      'export const A = () => { const query = useQuery(o); return show({ query }); };',
      'export const A = () => { const query = useQuery(o); return show({ a: query }); };',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
