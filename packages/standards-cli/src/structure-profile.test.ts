import { afterEach, describe, expect, it } from 'bun:test';
import { collectStructureProblems } from './structure-check';
import {
  CANONICAL_SCRIPTS,
  cleanupStructureTmps,
  newStructureTmp,
  ROOT_LINT_SCRIPTS,
  TSCONFIG,
  turboJson,
  writeCiSecretsPair,
  writeInto as write,
} from './structure-test-support';

afterEach(cleanupStructureTmps);

const CLI = 'bun packages/standards-cli/src/cli.ts';
const SOURCE_GATE_COMMANDS = {
  check: [
    `${CLI} structure --profile source`,
    `${CLI} source-text`,
    `${CLI} agents --check`,
    `${CLI} github --check`,
    'turbo run lint fmt:check check-types test test:repository --output-logs=errors-only',
  ],
  'check:fix': [
    `${CLI} structure --profile source`,
    `${CLI} source-text`,
    `${CLI} agents --write`,
    `${CLI} github --check`,
    'turbo run lint:fix check-types test test:repository --output-logs=errors-only',
  ],
} as const;
const INVALID_SOURCE_GATES = (['check', 'check:fix'] as const).flatMap(
  (name) => {
    const [structure, sourceText, agents, github] = SOURCE_GATE_COMMANDS[name];
    return [
      [
        `${name} reversed`,
        name,
        [github, structure, sourceText, agents].join(' && '),
      ],
      [
        `${name} interleaved`,
        name,
        [structure, 'true', sourceText, agents, github].join(' && '),
      ],
      [
        `${name} extra`,
        name,
        ['true', structure, sourceText, agents, github].join(' && '),
      ],
    ] as const;
  },
);

const sourceRootManifest = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: 'standards',
  version: '0.0.0',
  packageManager: 'bun@1.4.0',
  workspaces: ['packages/*'],
  scripts: {
    standards: CLI,
    check: SOURCE_GATE_COMMANDS.check.join(' && '),
    'check:fix': SOURCE_GATE_COMMANDS['check:fix'].join(' && '),
    ...ROOT_LINT_SCRIPTS,
  },
  ...overrides,
});

const CLI_SCRIPTS = {
  ...CANONICAL_SCRIPTS,
  test: 'bun scripts/run-tests.ts package',
  'test:repository': 'bun scripts/run-tests.ts repository',
};

const cliManifest = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: '@davidvornholt/standards',
  version: '0.6.0',
  bin: { standards: 'src/cli.ts' },
  scripts: CLI_SCRIPTS,
  ...overrides,
});

// The standards source repository shape: the root gate runs the local CLI and
// the published bin-only CLI workspace carries a release SemVer.
const buildSource = (
  root: Record<string, unknown> = sourceRootManifest(),
  cli: Record<string, unknown> | null = cliManifest(),
): string => {
  const dir = newStructureTmp('structure-source-');
  write(dir, 'package.json', JSON.stringify(root));
  write(dir, 'turbo.json', turboJson());
  writeCiSecretsPair(dir);
  if (cli !== null) {
    write(dir, 'packages/standards-cli/package.json', JSON.stringify(cli));
    write(dir, 'packages/standards-cli/tsconfig.json', TSCONFIG);
  }
  return dir;
};

describe('source profile', () => {
  it('accepts the standards source repository shape', async () => {
    expect(await collectStructureProblems(buildSource(), 'source')).toEqual([]);
  });

  it('keeps rejecting the source shape under the consumer profile', async () => {
    expect(await collectStructureProblems(buildSource(), 'consumer')).toEqual([
      'package.json: root script "check" must run turbo run lint fmt:check check-types test build test:browser --output-logs=errors-only',
      'package.json: root script "check:fix" must run turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
      'packages/standards-cli: script "test" must run bun test, optionally with --isolate, --parallel[=<n>] and --timeout=<ms>',
      'packages/standards-cli: internal workspace version must be "0.0.0"',
      'packages/standards-cli: package must define its public API with "exports"',
    ]);
  });

  it('pins the deliberate source root gate scripts exactly', async () => {
    const scripts = {
      standards: `true && ${CLI}`,
      check:
        'bun run standards check && turbo run lint fmt:check check-types test build test:browser --output-logs=errors-only',
      'check:fix':
        'bun run standards check && turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
      lint: `true && ${ROOT_LINT_SCRIPTS.lint}`,
    };
    const problems = await collectStructureProblems(
      buildSource(sourceRootManifest({ scripts })),
      'source',
    );
    expect(problems).toEqual([
      `package.json: root script "standards" must run exactly ${CLI}`,
      `package.json: root script "check" must run exactly ${SOURCE_GATE_COMMANDS.check.join(' && ')}`,
      `package.json: root script "check:fix" must run exactly ${SOURCE_GATE_COMMANDS['check:fix'].join(' && ')}`,
      'package.json: root script "lint" must run exactly bun lint, which --ignore-pattern=<path> options may follow',
      'package.json: root script "lint:fix" must run exactly bun lint --fix && bun fmt',
      'package.json: root script "fmt" must run exactly bun fmt, which --ignore-pattern=<path> options may follow',
      'package.json: root script "fmt:check" must run exactly bun fmt --check',
    ]);
  });

  it.each(INVALID_SOURCE_GATES)(
    'rejects a non-exact source gate: %s',
    async (_label, name, script) => {
      const root = sourceRootManifest();
      const scripts = {
        ...(root.scripts as Record<string, string>),
        [name]: script,
      };
      const problems = await collectStructureProblems(
        buildSource({ ...root, scripts }),
        'source',
      );
      expect(problems).toContain(
        `package.json: root script "${name}" must run exactly ${SOURCE_GATE_COMMANDS[name].join(' && ')}`,
      );
    },
  );

  it('requires the published CLI workspace to exist', async () => {
    const problems = await collectStructureProblems(
      buildSource(sourceRootManifest(), null),
      'source',
    );
    expect(problems).toContain(
      'packages/standards-cli: the source profile requires the published CLI workspace',
    );
  });

  it('rejects workspace lint scripts in the source repository too', async () => {
    const problems = await collectStructureProblems(
      buildSource(
        sourceRootManifest(),
        cliManifest({
          scripts: { ...CLI_SCRIPTS, ...ROOT_LINT_SCRIPTS },
        }),
      ),
      'source',
    );
    expect(problems).toEqual([
      'packages/standards-cli: remove script "lint"; the root script "lint" covers every workspace',
      'packages/standards-cli: remove script "lint:fix"; the root script "lint:fix" covers every workspace',
      'packages/standards-cli: remove script "fmt"; the root script "fmt" covers every workspace',
      'packages/standards-cli: remove script "fmt:check"; the root script "fmt:check" covers every workspace',
    ]);
  });

  it('requires the root lint tasks in the source repository too', async () => {
    const dir = buildSource();
    write(
      dir,
      'turbo.json',
      turboJson({
        lint: { outputs: [] },
        '//#fmt:check': { outputs: [] },
        '//#lint:fix': { outputs: [] },
      }),
    );
    expect(await collectStructureProblems(dir, 'source')).toEqual([
      'turbo.json: define the root task "//#lint" as { "outputs": [] }; Turbo runs the root "lint" script only through that task, so without it turbo run lint does nothing',
      'turbo.json: set "cache": false on the root task "//#lint:fix"; a cache hit replays the previous output instead of fixing anything',
      'turbo.json: remove task "lint"; linting and formatting run once at the repository root through its "//#" tasks',
    ]);
  });

  it('holds the published CLI to the other workspace rules and to both test tasks', async () => {
    const problems = await collectStructureProblems(
      buildSource(
        sourceRootManifest(),
        cliManifest({ scripts: { test: 'bun test' } }),
      ),
      'source',
    );
    expect(problems).toEqual([
      'packages/standards-cli: script "check-types" must run tsc --noEmit',
      'packages/standards-cli: script "test" must be "bun scripts/run-tests.ts package"',
      'packages/standards-cli: script "test:repository" must be "bun scripts/run-tests.ts repository"',
    ]);
  });
});
