import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-request-url-origin';
const FILE = 'apps/web/src/a.ts';

describe('the request address as the site address', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const a = new URL(request.url).origin;',
      'export const a = new URL(ctx.req.url).host;',
      "export const a = new URL('/anmelden', request.url);",
      'export const f = () => { const { host } = new URL(request.url); return host; };',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'export const a = new URL(request.url).pathname;',
      "export const a = new URL('./b', request.url).pathname;",
      'export const f = () => { const { pathname } = new URL(request.url); return pathname; };',
      'export const a = new URL(request.url).searchParams;',
      'export const a = new URL(settings.url).origin;',
      "export const a = new URL('/anmelden', publicOrigin);",
      [
        'apps/web/src/a.test.ts',
        'export const a = new URL(request.url).origin;',
      ],
      ['apps/cli/src/a.ts', 'export const a = new URL(request.url).origin;'],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
