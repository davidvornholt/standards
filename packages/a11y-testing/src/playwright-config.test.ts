import { describe, expect, it } from 'bun:test';
import { createA11yPlaywrightConfig } from './playwright-config';

const a11ySpecPattern = /.*\.a11y\.ts/u;

describe('createA11yPlaywrightConfig', () => {
  it('keeps running the old accessibility suites', () => {
    const config = createA11yPlaywrightConfig({
      baseUrl: 'http://127.0.0.1:3000',
      webServerCommand: 'bun run start',
    });

    expect(config.testDir).toBe('./a11y');
    expect(config.testMatch).toEqual(a11ySpecPattern);
    expect(config.use).toEqual({ baseURL: 'http://127.0.0.1:3000' });
  });
});
