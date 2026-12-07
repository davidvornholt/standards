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
  it('accepts the accessibility gate of an app that has not moved to a browser suite', async () => {
    const scripts = {
      ...(rootManifest().scripts as Record<string, string>),
      check:
        'standards check && turbo run lint check-types test build test:a11y --output-logs=errors-only',
      'check:fix':
        'standards check && turbo run lint:fix check-types test build test:a11y --output-logs=errors-only',
    };
    expect(await collect(buildConsumer(rootManifest({ scripts })))).toEqual([]);
  });

  it('requires the gate and a root script to run a browser suite', async () => {
    const scripts = {
      ...(rootManifest().scripts as Record<string, string>),
      check:
        'standards check && turbo run lint check-types test build test:a11y --output-logs=errors-only',
    };
    const consumer = buildConsumer(rootManifest({ scripts }));
    write(consumer, 'apps/web/browser/sign-in.browser.ts', 'export {};\n');
    const problems = await collect(consumer);
    expect(problems).toContain(
      'package.json: root script "check" must run turbo run lint check-types test build test:browser --output-logs=errors-only',
    );
    expect(problems).not.toContain(
      'package.json: root script "check:fix" must run turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
    );
    expect(problems).toContain(
      'package.json: root script "test:browser" must run turbo run test:browser',
    );
  });

  it('requires the gate to run both suites while one workspace still has the old one', async () => {
    const consumer = buildConsumer();
    write(consumer, 'apps/web/a11y/home.a11y.ts', 'export {};\n');
    write(consumer, 'packages/ui/browser/menu.browser.ts', 'export {};\n');
    expect(await collect(consumer)).toContain(
      'package.json: root script "check" must run turbo run lint check-types test build test:browser test:a11y --output-logs=errors-only',
    );
  });

  it('requires a safe root test:a11y script once a workspace has a suite', async () => {
    const scripts = {
      ...(rootManifest().scripts as Record<string, string>),
      'test:a11y': '',
    };
    const consumer = buildConsumer(rootManifest({ scripts }));
    write(consumer, 'apps/web/a11y/home.a11y.ts', 'export {};\n');
    const problems = await collect(consumer);
    expect(problems).toContain(
      'package.json: root script "test:a11y" must run turbo run test:a11y',
    );
  });
});
