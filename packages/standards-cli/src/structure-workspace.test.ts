import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectWorkspace, type Workspace } from './structure-workspace';

const tmps: Array<string> = [];

afterEach(() => {
  for (const dir of tmps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CANONICAL_SCRIPTS = {
  'check-types': 'tsc --noEmit',
  test: 'bun test',
};

const TSCONFIG = '{ "extends": "@davidvornholt/typescript-config/base" }\n';

const makeWorkspace = (
  manifest: Record<string, unknown>,
  files: Record<string, string> = { 'tsconfig.json': TSCONFIG },
  rel = 'apps/web',
): Workspace => {
  const dir = mkdtempSync(join(tmpdir(), 'structure-ws-'));
  tmps.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return { rel, dir, manifest };
};

const inspect = (ws: Workspace, names: ReadonlySet<string> = new Set()) =>
  inspectWorkspace(ws, names, 'consumer');

const baseManifest = (): Record<string, unknown> => ({
  name: '@repo/web',
  version: '0.0.0',
  scripts: { ...CANONICAL_SCRIPTS },
});

describe('inspectWorkspace manifest rules', () => {
  it('accepts a canonical workspace without a browser suite', async () => {
    const result = await inspect(makeWorkspace(baseManifest()));
    expect(result).toEqual({ problems: [], browserSuiteScripts: [] });
  });

  it('reports every missing or divergent canonical script', async () => {
    const ws = makeWorkspace({
      ...baseManifest(),
      scripts: {
        'check-types': 'tsc --noEmit --help',
        test: 'bun test --help',
      },
    });
    const { problems } = await inspect(ws);
    expect(problems).toEqual([
      'apps/web: script "check-types" must run tsc --noEmit',
      'apps/web: script "test" must run bun test, optionally with --isolate and --parallel[=<n>]',
    ]);
  });

  it('requires internal workspace version 0.0.0', async () => {
    const ws = makeWorkspace({ ...baseManifest(), version: '1.2.3' });
    const { problems } = await inspect(ws);
    expect(problems).toContain(
      'apps/web: internal workspace version must be "0.0.0"',
    );
  });

  it('requires workspace:* for internal dependencies in every field', async () => {
    const ws = makeWorkspace({
      ...baseManifest(),
      dependencies: { '@repo/ui': '0.0.0', 'left-pad': '^1.0.0' },
      devDependencies: { '@repo/config': 'workspace:*' },
    });
    const { problems } = await inspect(
      ws,
      new Set(['@repo/ui', '@repo/config']),
    );
    expect(problems).toEqual([
      'apps/web: internal dependency "@repo/ui" must use "workspace:*"',
    ]);
  });

  it('requires exports for packages/* but not for apps/*', async () => {
    const pkg = makeWorkspace(
      { ...baseManifest(), name: '@repo/ui' },
      { 'tsconfig.json': TSCONFIG },
      'packages/ui',
    );
    const app = makeWorkspace(baseManifest());
    expect((await inspect(pkg)).problems).toEqual([
      'packages/ui: package must define its public API with "exports"',
    ]);
    expect((await inspect(app)).problems).toEqual([]);
  });

  it('exempts the shared config package from the inheritance rule', async () => {
    const ws = makeWorkspace(
      {
        ...baseManifest(),
        name: '@davidvornholt/typescript-config',
        exports: { './base': './base.json' },
      },
      { 'tsconfig.json': '{ "extends": "./base.json" }\n' },
      'packages/typescript-config',
    );
    expect((await inspect(ws)).problems).toEqual([]);
  });
});

describe('inspectWorkspace root-only lint scripts', () => {
  const rootOnlyProblem = (name: string): string =>
    `apps/web: remove script "${name}"; linting runs once at the repository root through the root "lint" and "lint:fix" scripts`;

  it.each([
    ['lint', 'biome check --error-on-warnings .'],
    ['lint:fix', 'biome check --write --error-on-warnings .'],
    ['lint', 'eslint .'],
    ['lint:fix', ''],
  ])('rejects a workspace %s script: %s', async (name, script) => {
    const ws = makeWorkspace({
      ...baseManifest(),
      scripts: { ...CANONICAL_SCRIPTS, [name]: script },
    });
    expect((await inspect(ws)).problems).toEqual([rootOnlyProblem(name)]);
  });

  it('reports both lint scripts, even when one is not a string', async () => {
    const ws = makeWorkspace({
      ...baseManifest(),
      scripts: { ...CANONICAL_SCRIPTS, lint: null, 'lint:fix': 'biome' },
    });
    expect((await inspect(ws)).problems).toEqual([
      rootOnlyProblem('lint'),
      rootOnlyProblem('lint:fix'),
    ]);
  });
});

describe('inspectWorkspace tsconfig and browser suite wiring', () => {
  it('requires tsconfig.json to extend the shared config', async () => {
    const missing = makeWorkspace(baseManifest(), {});
    const standalone = makeWorkspace(baseManifest(), {
      'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
    });
    const expected =
      'apps/web: tsconfig.json must extend @davidvornholt/typescript-config';
    expect((await inspect(missing)).problems).toEqual([expected]);
    expect((await inspect(standalone)).problems).toEqual([expected]);
  });

  it.each(['', 'playwright test --list', 'isolated-playwright --ui'])(
    'rejects a non-executing accessibility gate %#',
    async (testA11y) => {
      const ws = makeWorkspace(
        {
          ...baseManifest(),
          scripts: { ...CANONICAL_SCRIPTS, 'test:a11y': testA11y },
        },
        {
          'tsconfig.json': TSCONFIG,
          'a11y/home.a11y.ts': 'export {};\n',
        },
      );
      const result = await inspect(ws);
      expect(result.browserSuiteScripts).toEqual(['test:a11y']);
      expect(result.problems).toEqual([
        'apps/web: a *.a11y.ts suite requires a non-empty "test:a11y" script that runs playwright test or isolated-playwright',
        'apps/web: a *.a11y.ts suite requires a direct dependency on @axe-core/playwright',
        'apps/web: a *.a11y.ts suite requires a direct dependency on @playwright/test',
      ]);
    },
  );

  it.each([
    'bun run prepare-a11y && playwright test --config playwright.config.ts',
    'bun run prepare-a11y && isolated-playwright --config playwright.config.ts',
  ])('accepts a fully wired explicit a11y suite %#', async (testA11y) => {
    const ws = makeWorkspace(
      {
        ...baseManifest(),
        scripts: { ...CANONICAL_SCRIPTS, 'test:a11y': testA11y },
        devDependencies: {
          '@axe-core/playwright': '^4.0.0',
          '@playwright/test': '^1.0.0',
        },
      },
      {
        'tsconfig.json': TSCONFIG,
        'playwright.config.ts': 'export {};\n',
        'a11y/home.a11y.ts': 'export {};\n',
      },
    );
    const result = await inspect(ws);
    expect(result).toEqual({
      problems: [],
      browserSuiteScripts: ['test:a11y'],
    });
  });

  it.each(['playwright test', 'isolated-playwright --workers=50%'])(
    'accepts a fully wired browser suite %#',
    async (testBrowser) => {
      const ws = makeWorkspace(
        {
          ...baseManifest(),
          scripts: { ...CANONICAL_SCRIPTS, 'test:browser': testBrowser },
          devDependencies: {
            '@axe-core/playwright': '^4.0.0',
            '@playwright/test': '^1.0.0',
          },
        },
        {
          'tsconfig.json': TSCONFIG,
          'playwright.config.ts': 'export {};\n',
          'browser/sign-in.browser.ts': 'export {};\n',
        },
      );
      expect(await inspect(ws)).toEqual({
        problems: [],
        browserSuiteScripts: ['test:browser'],
      });
    },
  );

  it('rejects a workspace that holds both kinds of suite', async () => {
    const ws = makeWorkspace(
      {
        ...baseManifest(),
        scripts: {
          ...CANONICAL_SCRIPTS,
          'test:a11y': 'playwright test',
          'test:browser': 'playwright test',
        },
        devDependencies: {
          '@axe-core/playwright': '^4.0.0',
          '@playwright/test': '^1.0.0',
        },
      },
      {
        'tsconfig.json': TSCONFIG,
        'a11y/home.a11y.ts': 'export {};\n',
        'browser/sign-in.browser.ts': 'export {};\n',
      },
    );
    expect(await inspect(ws)).toEqual({
      problems: [
        "apps/web: move the *.a11y.ts suite into the *.browser.ts suite in one change; a workspace can't hold both",
      ],
      browserSuiteScripts: ['test:browser', 'test:a11y'],
    });
  });

  it('only activates browser suite wiring for explicit suites in source', async () => {
    const ws = makeWorkspace(baseManifest(), {
      'tsconfig.json': TSCONFIG,
      'playwright.config.ts': 'export {};\n',
      'node_modules/pkg/home.a11y.ts': 'export {};\n',
      'node_modules/pkg/home.browser.ts': 'export {};\n',
    });
    expect(await inspect(ws)).toEqual({
      problems: [],
      browserSuiteScripts: [],
    });
  });
});

describe('isolated and parallel workspace tests', () => {
  for (const test of [
    'bun test --isolate',
    'bun test --parallel',
    'bun test --parallel=4',
    'bun test --parallel --isolate',
    'bun test --isolate --parallel=2',
  ]) {
    it(`accepts a Bun runner option that keeps every test and coverage: ${test}`, async () => {
      const ws = makeWorkspace({
        ...baseManifest(),
        scripts: { ...CANONICAL_SCRIPTS, test },
      });
      expect((await inspect(ws)).problems).toEqual([]);
    });
  }

  for (const test of [
    'bun test --isolate --help',
    'bun test --isolate --only',
    'bun test --isolate src/single.test.ts',
    'bun test --isolate || true',
    'bun test --isolate; true',
    'echo bun test --isolate',
    'bun test --parallel 4',
    'bun test --parallel=0',
    'bun test --parallel=-1',
    'bun test --parallel=',
    'bun test --parallel --parallel=2',
    'bun test --isolate --isolate',
    'bun test --parallel --bail',
    'bun test --parallel=4 src',
  ]) {
    it(`rejects a test gate that skips coverage or execution: ${test}`, async () => {
      const ws = makeWorkspace({
        ...baseManifest(),
        scripts: { ...CANONICAL_SCRIPTS, test },
      });
      expect((await inspect(ws)).problems).toContain(
        'apps/web: script "test" must run bun test, optionally with --isolate and --parallel[=<n>]',
      );
    });
  }
});
