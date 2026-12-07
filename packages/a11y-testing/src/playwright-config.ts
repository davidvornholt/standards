// The old name of @davidvornholt/browser-testing, kept until every app has
// moved its accessibility suite to a browser suite. It runs the old
// `a11y/*.a11y.ts` files.
import {
  mobileDeviceTag as browserMobileDeviceTag,
  createBrowserTestConfig,
} from '@davidvornholt/browser-testing/playwright-config';

const a11ySpecPattern = /.*\.a11y\.ts/u;

export const mobileDeviceTag = browserMobileDeviceTag;

export const createA11yPlaywrightConfig = (
  options: Parameters<typeof createBrowserTestConfig>[0],
) => ({
  ...createBrowserTestConfig(options),
  testDir: './a11y',
  testMatch: a11ySpecPattern,
});
