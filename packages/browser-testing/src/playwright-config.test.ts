import { describe, expect, it } from 'bun:test';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createBrowserTestConfig, mobileDeviceTag } from './playwright-config';

const expectedBrowserSpecPattern = /.*\.browser\.ts/u;
const originalCiValue = process.env.CI;

const restoreCi = () => {
  if (originalCiValue === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = originalCiValue;
  }
};

const withCi = <T>(ciValue: string | undefined, run: () => T): T => {
  if (ciValue === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = ciValue;
  }

  try {
    return run();
  } finally {
    restoreCi();
  }
};

describe('createBrowserTestConfig', () => {
  it('configures the shared browser test runner shape', () => {
    const config = withCi(undefined, () =>
      createBrowserTestConfig({
        baseUrl: 'http://127.0.0.1:3000',
        webServerCommand: 'bun run start',
      }),
    );

    expect(config.testDir).toBe('./browser');
    expect(config.testMatch).toEqual(expectedBrowserSpecPattern);
    expect(config.fullyParallel).toBe(true);
    expect(config.forbidOnly).toBe(false);
    expect(config.retries).toBe(0);
    expect(config.reporter).toBe('list');
    expect(config.workers).toBeUndefined();
    expect(config.use).toEqual({
      baseURL: 'http://127.0.0.1:3000',
      trace: 'on-first-retry',
    });
    expect(config.webServer).toMatchObject({
      command: 'bun run start',
      url: 'http://127.0.0.1:3000',
      reuseExistingServer: false,
      timeout: 120_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
    });
    expect(config.webServer).not.toHaveProperty('stdout');
    expect(config.projects?.map((project) => project.name)).toEqual([
      'desktop-chromium',
      'mobile-chromium',
    ]);
  });

  it('runs only tests tagged as device-dependent on the emulated phone', () => {
    const config = withCi(undefined, () =>
      createBrowserTestConfig({
        baseUrl: 'http://127.0.0.1:3000',
        webServerCommand: 'bun run start',
      }),
    );
    const [desktop, mobile] = config.projects ?? [];

    expect(desktop?.grep).toBeUndefined();
    expect(desktop?.use).toMatchObject({ isMobile: false, hasTouch: false });
    expect(mobile?.use).toMatchObject({ isMobile: true, hasTouch: true });
    const grep = mobile?.grep;
    if (!(grep instanceof RegExp)) {
      throw new Error('The phone project needs a single grep pattern');
    }
    expect(grep.test(`login works ${mobileDeviceTag}`)).toBe(true);
    expect(grep.test('login works')).toBe(false);
  });

  it('uses stricter retry and reporting defaults in CI', () => {
    const config = withCi('true', () =>
      createBrowserTestConfig({
        baseUrl: 'http://127.0.0.1:3000',
        webServerCommand: 'bun run start',
      }),
    );

    expect(config.forbidOnly).toBe(true);
    expect(config.retries).toBe(1);
    expect(config.reporter).toEqual([
      ['dot'],
      [fileURLToPath(new URL('./server-output-reporter.ts', import.meta.url))],
    ]);
    expect(config.webServer).toMatchObject({ stdout: 'pipe' });
    expect(config.workers).toBe('100%');
  });
});
