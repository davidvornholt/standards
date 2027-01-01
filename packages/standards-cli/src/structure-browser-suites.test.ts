import { afterEach, describe, expect, it } from 'bun:test';
import { collectStructureProblems } from './structure-check';
import {
  buildConsumer,
  cleanupStructureTmps,
  consumerRootManifest as rootManifest,
  writeInto as write,
} from './structure-test-support';

afterEach(cleanupStructureTmps);
const collect = (dir: string) => collectStructureProblems(dir, 'consumer');

describe('collectStructureProblems browser suites', () => {
  it('requires the gate and a root script to run a browser suite', async () => {
    const scripts = {
      ...(rootManifest().scripts as Record<string, string>),
      check:
        'bun run standards check && turbo run lint fmt:check check-types test build --output-logs=errors-only',
    };
    const consumer = buildConsumer(rootManifest({ scripts }));
    write(consumer, 'apps/web/browser/sign-in.browser.ts', 'export {};\n');
    const problems = await collect(consumer);
    expect(problems).toContain(
      'package.json: root script "check" must run turbo run lint fmt:check check-types test build test:browser --output-logs=errors-only',
    );
    expect(problems).not.toContain(
      'package.json: root script "check:fix" must run turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
    );
    expect(problems).toContain(
      'package.json: root script "test:browser" must run turbo run test:browser',
    );
  });
});
