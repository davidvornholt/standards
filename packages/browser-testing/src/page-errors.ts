import type * as playwright from '@playwright/test';

export type ErrorRecordingPage = Pick<playwright.Page, 'pageErrors' | 'url'>;

// A few frames of the stack show where the error was thrown, which is enough
// to find it; a bundled production stack goes on for dozens of frames. Some
// errors arrive with an empty stack, such as React's recoverable errors, so
// the name and message come from the error itself.
const stackFramesShown = 3;
const stackFrame = /^\s+at /u;

const describeError = (error: Error): string =>
  [
    `${error.name}: ${error.message}`,
    ...(error.stack ?? '')
      .split('\n')
      .filter((line) => stackFrame.test(line))
      .slice(0, stackFramesShown)
      .map((frame) => frame.trim()),
  ].join('\n        ');

// A browser skips the running view transition when the next one starts, and
// rejects the skipped one's `ready` promise. The page itself still changes,
// and only the animation is cut short. TanStack Router leaves that rejection
// unhandled, so a suite would fail whenever one navigation closely follows
// another.
const isSkippedTransition = (error: Error): boolean =>
  error.name === 'AbortError' &&
  error.message.startsWith('Transition was skipped');

// Fails when the page has thrown an uncaught error or left a promise rejection
// unhandled since it opened, including on pages it left by navigating. A page
// that throws while it hydrates can still render its server HTML, so its
// headings and scans pass while every control on it is dead. Playwright keeps
// a page's last 200 errors whether or not a test listens for them.
export const failOnPageErrors = async (
  page: ErrorRecordingPage,
): Promise<void> => {
  const errors = (await page.pageErrors({ filter: 'all' })).filter(
    (error) => !isSkippedTransition(error),
  );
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
