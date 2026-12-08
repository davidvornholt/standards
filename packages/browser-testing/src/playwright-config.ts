import process from 'node:process';
import { fileURLToPath } from 'node:url';

const playwright = await import('@playwright/test');

const serverOutputReporter = fileURLToPath(
  new URL('./server-output-reporter.ts', import.meta.url),
);

const browserSpecPattern = /.*\.browser\.ts/u;

const desktopDevice = playwright.devices['Desktop Chrome'];

// The phone every scan also covers. `scanWcag22AaViolations` narrows the page
// to this viewport for its second pass, and tests tagged `mobileDeviceTag` run
// on the full emulated device.
export const mobileDevice = playwright.devices['Pixel 7'];

// Tag a test whose result depends on the device or screen size, such as touch
// input, hover feedback, a responsive layout, or a branch on `isMobile`, so it
// also runs on the emulated phone. Untagged tests run on desktop only, because
// their scans already cover the phone's viewport.
export const mobileDeviceTag = '@mobile-device';

export const createBrowserTestConfig = (options: {
  readonly baseUrl: string;
  readonly webServerCommand: string;
}) => {
  const isCi = process.env.CI !== undefined;

  return playwright.defineConfig({
    testDir: './browser',
    testMatch: browserSpecPattern,
    fullyParallel: true,
    // A CI runner exists only for the gate, so the suite takes every core.
    // Local runs keep Playwright's default and leave room for the developer's
    // other work.
    ...(isCi ? { workers: '100%' } : {}),
    forbidOnly: isCi,
    retries: isCi ? 1 : 0,
    // In CI the web servers' output also goes to a file that the Standards
    // workflow keeps with the traces when the suite fails.
    reporter: isCi ? [['dot'], [serverOutputReporter]] : 'list',
    use: {
      baseURL: options.baseUrl,
      // Tracing every attempt would slow every test, so only retries record a
      // trace. CI retries a test only after its first attempt failed, so a
      // test that fails the gate leaves the trace of its failed retry.
      trace: 'on-first-retry',
    },
    webServer: {
      command: options.webServerCommand,
      url: options.baseUrl,
      // Always start this app's own server. Reusing whatever already answers on
      // the port could test a dev server or another app and pass. Give each app
      // a port that no dev server or other app's suite uses, because runs on
      // the host network share the host's ports.
      reuseExistingServer: false,
      timeout: 120_000,
      // Playwright prints a server's stderr and drops its stdout. CI prints
      // both, so the server output file gets both.
      ...(isCi ? { stdout: 'pipe' as const } : {}),
      // Stop the server with SIGTERM rather than Playwright's default SIGKILL,
      // so `serveOnFreshDatabase` can drop its database before it exits.
      gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
    },
    projects: [
      {
        name: 'desktop-chromium',
        use: { ...desktopDevice },
      },
      {
        name: 'mobile-chromium',
        grep: new RegExp(mobileDeviceTag, 'u'),
        use: { ...mobileDevice },
      },
    ],
  });
};
