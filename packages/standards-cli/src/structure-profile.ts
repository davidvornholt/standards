import { isRecord } from './github-settings-parse';

// Structure validation profiles. `consumer` is the contract every downstream
// repo satisfies. `source` is the standards template repository itself, which
// is deliberately not a consumer: its root gate runs the local CLI instead of
// a recursive `standards check`, and it publishes the CLI workspace as a
// released bin-only package. Pinning those exceptions here keeps them from
// drifting silently while the normal quality gate stays green.
export type StructureProfile = 'consumer' | 'source';

export const BROWSER_SUITE_SCRIPT = 'test:browser';
const consumerGate = (lint: string) =>
  `turbo run ${lint} check-types test build ${BROWSER_SUITE_SCRIPT} --output-logs=errors-only`;

export const PUBLISHED_CLI_WORKSPACE = 'packages/standards-cli';
const PUBLISHED_CLI_PACKAGE = '@davidvornholt/standards';
const SOURCE_CLI = `bun ${PUBLISHED_CLI_WORKSPACE}/src/cli.ts`;
// The published CLI runs its tests in two tasks that together run every file, so
// that a change outside the package reruns only the tests that can read it.
const PUBLISHED_CLI_TEST_SCRIPTS = {
  test: 'bun scripts/run-tests.ts package',
  'test:repository': 'bun scripts/run-tests.ts repository',
} as const;
const RELEASE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export type RootScriptExpectation = {
  readonly name: string;
  readonly commands: ReadonlyArray<string>;
  readonly exact: boolean;
  // The command may end in `--ignore-pattern=<path>` options.
  readonly skipsFiles?: boolean;
};

const SOURCE_ROOT_EXPECTATIONS: ReadonlyArray<RootScriptExpectation> = [
  { name: 'standards', commands: [SOURCE_CLI], exact: true },
  {
    name: 'check',
    commands: [
      `${SOURCE_CLI} structure --profile source`,
      `${SOURCE_CLI} source-text`,
      `${SOURCE_CLI} agents --check`,
      `${SOURCE_CLI} github --check`,
      'turbo run lint fmt:check check-types test test:repository --output-logs=errors-only',
    ],
    exact: true,
  },
  {
    name: 'check:fix',
    commands: [
      `${SOURCE_CLI} structure --profile source`,
      `${SOURCE_CLI} source-text`,
      `${SOURCE_CLI} agents --write`,
      `${SOURCE_CLI} github --check`,
      'turbo run lint:fix check-types test test:repository --output-logs=errors-only',
    ],
    exact: true,
  },
];

// `bun lint` and `bun fmt` run once over the whole repository from the root,
// which also covers root files. Inside another script, each of them runs the
// script of its own name with the arguments added, so only "lint" and "fmt" name
// the files that this repository skips.
const ROOT_LINT_EXPECTATIONS: ReadonlyArray<RootScriptExpectation> = [
  { name: 'lint', commands: ['bun lint'], exact: true, skipsFiles: true },
  { name: 'lint:fix', commands: ['bun lint --fix', 'bun fmt'], exact: true },
  { name: 'fmt', commands: ['bun fmt'], exact: true, skipsFiles: true },
  { name: 'fmt:check', commands: ['bun fmt --check'], exact: true },
];

const CONSUMER_GATE_EXPECTATIONS: ReadonlyArray<RootScriptExpectation> = [
  { name: 'check', commands: [consumerGate('lint fmt:check')], exact: false },
  { name: 'check:fix', commands: [consumerGate('lint:fix')], exact: false },
];

export const rootScriptExpectations = (
  profile: StructureProfile,
  hasBrowserSuite: boolean,
): ReadonlyArray<RootScriptExpectation> => [
  ...(profile === 'source'
    ? SOURCE_ROOT_EXPECTATIONS
    : CONSUMER_GATE_EXPECTATIONS),
  ...ROOT_LINT_EXPECTATIONS,
  ...(hasBrowserSuite
    ? [
        {
          name: BROWSER_SUITE_SCRIPT,
          commands: [`turbo run ${BROWSER_SUITE_SCRIPT}`],
          exact: false,
        },
      ]
    : []),
];

// The problems with the published CLI's test scripts, or null for a workspace
// that follows the normal rule.
export const inspectPublishedCliTests = (
  profile: StructureProfile,
  rel: string,
  manifest: Record<string, unknown>,
): ReadonlyArray<string> | null => {
  if (profile !== 'source' || rel !== PUBLISHED_CLI_WORKSPACE) {
    return null;
  }
  const scripts = isRecord(manifest.scripts) ? manifest.scripts : {};
  return Object.entries(PUBLISHED_CLI_TEST_SCRIPTS)
    .filter(([name, script]) => scripts[name] !== script)
    .map(([name, script]) => `${rel}: script "${name}" must be "${script}"`);
};

// The published CLI ships as a released bin-only package: it carries a release
// SemVer instead of the internal "0.0.0" and exposes its public API through
// "bin" instead of "exports". Everything else follows the normal rules.
const inspectPublishedCli = (
  manifest: Record<string, unknown>,
): ReadonlyArray<string> => [
  ...(manifest.name === PUBLISHED_CLI_PACKAGE
    ? []
    : [
        `${PUBLISHED_CLI_WORKSPACE}: published CLI package name must be "${PUBLISHED_CLI_PACKAGE}"`,
      ]),
  ...(typeof manifest.version === 'string' &&
  manifest.version !== '0.0.0' &&
  RELEASE_SEMVER.test(manifest.version)
    ? []
    : [
        `${PUBLISHED_CLI_WORKSPACE}: published CLI version must be a stable release SemVer, not "0.0.0"`,
      ]),
  ...(isRecord(manifest.bin) &&
  Object.keys(manifest.bin).length === 1 &&
  manifest.bin.standards === 'src/cli.ts'
    ? []
    : [
        `${PUBLISHED_CLI_WORKSPACE}: published CLI bin must be exactly { "standards": "src/cli.ts" }`,
      ]),
  ...(manifest.private === true
    ? [`${PUBLISHED_CLI_WORKSPACE}: published CLI must not be private`]
    : []),
  ...(manifest.exports === undefined
    ? []
    : [
        `${PUBLISHED_CLI_WORKSPACE}: published CLI must be bin-only and must not define "exports"`,
      ]),
];

export const inspectVersionAndExports = (
  profile: StructureProfile,
  rel: string,
  manifest: Record<string, unknown>,
): ReadonlyArray<string> => {
  if (profile === 'source' && rel === PUBLISHED_CLI_WORKSPACE) {
    return inspectPublishedCli(manifest);
  }
  return [
    ...(manifest.version === '0.0.0'
      ? []
      : [`${rel}: internal workspace version must be "0.0.0"`]),
    ...(rel.startsWith('packages/') && manifest.exports === undefined
      ? [`${rel}: package must define its public API with "exports"`]
      : []),
  ];
};

// The source profile only means anything in the repository that owns and
// publishes the CLI; failing loudly when that workspace is absent keeps the
// profile from being applied to the wrong repository shape.
export const missingPublishedCliProblems = (
  profile: StructureProfile,
  workspaces: ReadonlyArray<{ readonly rel: string }>,
): ReadonlyArray<string> =>
  profile === 'source' &&
  !workspaces.some((ws) => ws.rel === PUBLISHED_CLI_WORKSPACE)
    ? [
        `${PUBLISHED_CLI_WORKSPACE}: the source profile requires the published CLI workspace`,
      ]
    : [];
