import { describe, expect, it } from 'bun:test';
import type * as playwright from '@playwright/test';
import { scanWcag22AaViolations } from './axe';
import { type ErrorRecordingPage, failOnPageErrors } from './page-errors';

const pageThatThrew = (
  ...errors: ReadonlyArray<Error>
): ErrorRecordingPage & { readonly filters: Array<string | undefined> } => {
  const filters: Array<string | undefined> = [];
  return {
    filters,
    url: () => 'http://127.0.0.1:3150/settings',
    pageErrors: (options) => {
      filters.push(options?.filter);
      return Promise.resolve([...errors]);
    },
  };
};

const hydrationError = (): Error => {
  const error = new TypeError(
    "Cannot read properties of undefined (reading 'env')",
  );
  error.stack = [
    "TypeError: Cannot read properties of undefined (reading 'env')",
    '    at server-only.js:1:10',
    '    at hydrate (app.js:2:20)',
    '    at main (app.js:3:30)',
    '    at boot (app.js:4:40)',
  ].join('\n');
  return error;
};

describe('failOnPageErrors', () => {
  it('passes a page that threw nothing', async () => {
    await expect(failOnPageErrors(pageThatThrew())).resolves.toBeUndefined();
  });

  it('fails with each error, where it was thrown, and how to expect it', async () => {
    const page = pageThatThrew(hydrationError(), new Error('second failure'));

    const failure = failOnPageErrors(page);

    await expect(failure).rejects.toThrow(
      [
        'The page, now at http://127.0.0.1:3150/settings, threw 2 uncaught errors:',
        "  - TypeError: Cannot read properties of undefined (reading 'env')",
        '        at server-only.js:1:10',
        '        at hydrate (app.js:2:20)',
        '        at main (app.js:3:30)',
        '  - Error: second failure',
      ].join('\n'),
    );
    await expect(failure).rejects.toThrow('page.clearPageErrors()');
  });

  it('passes over a skipped view transition, but no other aborted work', async () => {
    const skipped = new Error(
      'Transition was skipped. New ViewTransition started',
    );
    skipped.name = 'AbortError';
    const aborted = new Error('The user aborted a request.');
    aborted.name = 'AbortError';

    await expect(
      failOnPageErrors(pageThatThrew(skipped)),
    ).resolves.toBeUndefined();
    await expect(
      failOnPageErrors(pageThatThrew(skipped, aborted)),
    ).rejects.toThrow(
      'threw an uncaught error:\n  - AbortError: The user aborted a request.\n',
    );
  });

  it('names an error that arrives without a stack', async () => {
    const recoverable = new Error('Minified React error #419');
    recoverable.stack = '';

    await expect(failOnPageErrors(pageThatThrew(recoverable))).rejects.toThrow(
      'threw an uncaught error:\n  - Error: Minified React error #419\n',
    );
  });

  it('reads the errors of every page the tab showed, not only the current one', async () => {
    const page = pageThatThrew();

    await failOnPageErrors(page);

    expect(page.filters).toEqual(['all']);
  });
});

describe('scanWcag22AaViolations', () => {
  it('fails on a page that threw before it scans anything', async () => {
    const page = pageThatThrew(new Error('uncaught smoke failure'));

    // Only the error check runs, so the stand-in needs no other page method.
    const scan = scanWcag22AaViolations(page as unknown as playwright.Page);

    await expect(scan).rejects.toThrow(
      'threw an uncaught error:\n  - Error: uncaught smoke failure',
    );
  });
});
