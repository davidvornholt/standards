import type * as playwright from '@playwright/test';

export type ErrorRecordingPage = Pick<playwright.Page, 'pageErrors' | 'url'>;

// The first lines of a stack name the error and where it was thrown, which is
// enough to find it; a bundled production stack goes on for dozens of frames.
const stackLinesShown = 4;

const describeError = (error: Error): string =>
  (error.stack ?? `${error.name}: ${error.message}`)
    .split('\n')
    .slice(0, stackLinesShown)
    .join('\n    ');

// Fails when the page has thrown an uncaught error or left a promise rejection
// unhandled since it opened, including on pages it left by navigating. A page
// that throws while it hydrates can still render its server HTML, so its
// headings and scans pass while every control on it is dead. Playwright keeps
// a page's last 200 errors whether or not a test listens for them.
export const failOnPageErrors = async (
  page: ErrorRecordingPage,
): Promise<void> => {
  const errors = await page.pageErrors({ filter: 'all' });
  if (errors.length === 0) {
    return;
  }
  throw new Error(
    [
      `The page, now at ${page.url()}, threw ${errors.length === 1 ? 'an uncaught error' : `${errors.length} uncaught errors`}:`,
      ...errors.map((error) => `  - ${describeError(error)}`),
      'If the test makes the page throw on purpose, assert the errors with `page.pageErrors({ filter: "all" })` and clear them with `page.clearPageErrors()` before the scan.',
    ].join('\n'),
  );
};
