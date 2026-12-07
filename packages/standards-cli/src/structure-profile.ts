import { isRecord } from './github-settings-parse';

// Structure validation profiles. `consumer` is the contract every downstream
// repo satisfies. `source` is the standards template repository itself, which
// is deliberately not a consumer: its root gate runs the local CLI instead of
// a recursive `standards check`, and it publishes the CLI workspace as a
// released bin-only package. Pinning those exceptions here keeps them from
// drifting silently while the normal quality gate stays green.
export type StructureProfile = 'consumer' | 'source';

const consumerGate = (lint: string, tasks: ReadonlyArray<string>) =>
  `turbo run ${lint} check-types test build ${tasks.join(' ')} --output-logs=errors-only`;
// The browser suite tasks a consumer's gate may run, the canonical one first.
// `test:a11y` runs the old accessibility suites until every app has moved.
const GATE_BROWSER_TASKS: ReadonlyArray<ReadonlyArray<string>> = [
  ['test:browser'],
  ['test:a11y'],
  ['test:browser', 'test:a11y'],
];
const ROOT_LINT = 'biome check --error-on-warnings .';
const ROOT_LINT_FIX = 'biome check --write --error-on-warnings .';

export const PUBLISHED_CLI_WORKSPACE = 'packages/standards-cli';
const PUBLISHED_CLI_PACKAGE = '@davidvornholt/standards';
const SOURCE_CLI = `bun ${PUBLISHED_CLI_WORKSPACE}/src/cli.ts`;
const RELEASE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export type RootScriptExpectation = {
  readonly name: string;
  readonly commands: ReadonlyArray<string>;
  readonly exact: boolean;
  // Other command lists that satisfy the expectation as well.
  readonly alternatives?: ReadonlyArray<ReadonlyArray<string>>;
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
      'turbo run lint check-types test --output-logs=errors-only',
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
      'turbo run lint:fix check-types test --output-logs=errors-only',
    ],
    exact: true,
  },
];

// Biome runs once over the whole repository from the root. With the project
// domain on, every invocation loads the entire repository, so one root run
// replaces a full project load per workspace and also covers root files.
const ROOT_LINT_EXPECTATIONS: ReadonlyArray<RootScriptExpectation> = [
  { name: 'lint', commands: [ROOT_LINT], exact: true },
  { name: 'lint:fix', commands: [ROOT_LINT_FIX], exact: true },
];

// The gate runs every browser suite task that a workspace's suites need.
const consumerGateExpectations = (
  suiteScripts: ReadonlyArray<string>,
): ReadonlyArray<RootScriptExpectation> => {
  const [canonical = [], ...others] = GATE_BROWSER_TASKS.filter((tasks) =>
    suiteScripts.every((script) => tasks.includes(script)),
  );
  return (
    [
      ['check', 'lint'],
      ['check:fix', 'lint:fix'],
    ] as const
  ).map(([name, lint]) => ({
    name,
    commands: [consumerGate(lint, canonical)],
    exact: false,
    alternatives: others.map((tasks) => [consumerGate(lint, tasks)]),
  }));
};

export const rootScriptExpectations = (
  profile: StructureProfile,
  suiteScripts: ReadonlyArray<string>,
): ReadonlyArray<RootScriptExpectation> => [
  ...(profile === 'source'
    ? SOURCE_ROOT_EXPECTATIONS
    : consumerGateExpectations(suiteScripts)),
  ...ROOT_LINT_EXPECTATIONS,
  ...suiteScripts.map((script) => ({
    name: script,
    commands: [`turbo run ${script}`],
    exact: false,
  })),
];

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
