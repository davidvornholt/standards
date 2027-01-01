import { describe, expect, it } from 'bun:test';
import { type Case, reportedBy } from './plugin-test-support';

const RULE = 'standards/no-uncancellable-request';
const FILE = 'src/a.ts';

describe('requests that cancelling cannot stop', () => {
  it('rejects', () => {
    const cases: ReadonlyArray<Case> = [
      'export const a = generateText({ model, prompt });',
      'export const a = Effect.tryPromise(() => fetch(url));',
      'export const a = Effect.tryPromise({ try: () => fetch(url), catch: String });',
      'export const a = Effect.tryPromise(async (signal) => { await fetch(b, { signal }); return fetch(c); });',
      'export const a = Effect.tryPromise(() => fetch(new URL(path, base)));',
      'export const a = generateText({ model: provider({ abortSignal }) });',
      'export const a = Effect.tryPromise((signal) => fetch(url, { body: encode(signal) }));',
      'export const a = generateText({ ...options, model });',
      'export const a = Effect.tryPromise(() => fetch(url, { ...options, method }));',
      'export const a = Effect.tryPromise<Response, Error>({ try: () => fetch(url), catch: asError });',
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual(cases);
  });

  it('allows', () => {
    const cases: ReadonlyArray<Case> = [
      'export const a = streamText({ model, prompt, abortSignal: signal });',
      'export const a = streamText({ model, abortSignal });',
      'export const a = generateText({ ...options, abortSignal });',
      'export const a = generateText(options);',
      'export const a = Effect.tryPromise((signal) => { const options = { signal }; return fetch(url, options); });',
      'export const a = Effect.tryPromise((signal) => fetch(new Request(url, { signal })));',
      'export const a = Effect.tryPromise((signal) => fetch(url, { signal }));',
      'export const a = Effect.tryPromise(() => load(url));',
      ['src/a.test.ts', 'export const a = generateText({ model });'],
    ];
    expect(reportedBy(RULE, FILE, cases)).toEqual([]);
  });
});
