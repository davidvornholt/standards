import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from './github-settings-parse';
import {
  BROWSER_SUITE_SCRIPT,
  inspectPublishedCliTests,
  inspectVersionAndExports,
  type StructureProfile,
} from './structure-profile';
import { hasSafeCommand, parseSafeCommands } from './structure-script';
export type Workspace = {
  readonly rel: string;
  readonly dir: string;
  readonly manifest: Record<string, unknown>;
};
const TEST_SCRIPT =
  'bun test, optionally with --isolate, --parallel[=<n>] and --timeout=<ms>';
// `--isolate` and `--parallel` change only how Bun runs the test files: every
// file still runs, and Bun merges coverage and applies its threshold across
// the workers. `--parallel <n>` with a space is a file filter, so it fails.
// `--timeout` raises Bun's limit of 5 seconds per test, which a test that
// starts a process can exceed on a loaded machine.
const TEST_OPTION = /^--(?:isolate|parallel(?:=[1-9]\d*)?|timeout=[1-9]\d*)$/u;
const isTestCommand = (tokens: ReadonlyArray<string>): boolean => {
  const [runner, subcommand, ...options] = tokens;
  const names = options.map((option) => option.split('=')[0]);
  return (
    runner === 'bun' &&
    subcommand === 'test' &&
    options.every((option) => TEST_OPTION.test(option)) &&
    new Set(names).size === names.length
  );
};
const hasTestCommand = (script: string | null): boolean =>
  parseSafeCommands(script)?.some(isTestCommand) ?? false;
// Biome lints the whole repository once from the root "lint" scripts, and
// Turbo runs only that root task. A workspace copy would be a stale second
// entry point, so declaring one fails instead of being silently ignored.
const ROOT_ONLY_SCRIPTS = ['lint', 'lint:fix'] as const;
const BROWSER_SUITE_DEPENDENCIES = [
  '@axe-core/playwright',
  '@playwright/test',
] as const;
// A browser suite is a workspace's `browser/*.browser.ts` files, run by its
// `test:browser` script.
const BROWSER_SUITE_SUFFIX = '.browser.ts';
const DEPENDENCY_FIELDS =
  'dependencies devDependencies peerDependencies optionalDependencies'.split(
    ' ',
  );
const SHARED_TSCONFIG_PACKAGE = '@davidvornholt/typescript-config';
const SHARED_TSCONFIG_PATH =
  /^@davidvornholt\/typescript-config\/(?:base|next|react-library|tanstack-start)$/u;
const NON_EXECUTING_PLAYWRIGHT_OPTION =
  /^(?:-h|-V|--(?:debug|help|last-failed|list|only-changed|ui|version))(?:=|$)/u;
const IGNORED_DIRS = new Set('.git,.next,.turbo,dist,node_modules'.split(','));
const scriptOf = (
  manifest: Record<string, unknown>,
  name: string,
): string | null => {
  const scripts = isRecord(manifest.scripts) ? manifest.scripts : {};
  const script = scripts[name];
  return typeof script === 'string' ? script : null;
};
// `isolated-playwright` from @davidvornholt/browser-testing runs
// `playwright test` with the same arguments, network-isolated where the host
// allows it. Apps whose web server needs the host network call
// `playwright test`.
const playwrightRunOptions = (
  tokens: ReadonlyArray<string>,
): ReadonlyArray<string> | null => {
  if (tokens[0] === 'isolated-playwright') {
    return tokens.slice(1);
  }
  return tokens[0] === 'playwright' && tokens[1] === 'test'
    ? tokens.slice(2)
    : null;
};
const hasSafePlaywrightCommand = (script: string | null): boolean =>
  parseSafeCommands(script)?.some((tokens) =>
    playwrightRunOptions(tokens)?.every(
      (token) => !NON_EXECUTING_PLAYWRIGHT_OPTION.test(token),
    ),
  ) ?? false;
const containsBrowserSuite = async (dir: string): Promise<boolean> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  if (
    entries.some(
      (entry) => entry.isFile() && entry.name.endsWith(BROWSER_SUITE_SUFFIX),
    )
  ) {
    return true;
  }
  const nested = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !IGNORED_DIRS.has(entry.name))
      .map((entry) => containsBrowserSuite(join(dir, entry.name))),
  );
  return nested.includes(true);
};
const inspectScripts = (
  ws: Workspace,
  profile: StructureProfile,
): ReadonlyArray<string> => {
  const scripts = isRecord(ws.manifest.scripts) ? ws.manifest.scripts : {};
  const required = [
    hasSafeCommand(scriptOf(ws.manifest, 'check-types'), 'tsc --noEmit')
      ? []
      : [`${ws.rel}: script "check-types" must run tsc --noEmit`],
    inspectPublishedCliTests(profile, ws.rel, ws.manifest) ??
      (hasTestCommand(scriptOf(ws.manifest, 'test'))
        ? []
        : [`${ws.rel}: script "test" must run ${TEST_SCRIPT}`]),
  ].flat();
  const rootOnly = ROOT_ONLY_SCRIPTS.filter((name) =>
    Object.hasOwn(scripts, name),
  ).map(
    (name) =>
      `${ws.rel}: remove script "${name}"; linting runs once at the repository root through the root "lint" and "lint:fix" scripts`,
  );
  return [...required, ...rootOnly];
};
const declaredDependencies = (manifest: Record<string, unknown>) =>
  DEPENDENCY_FIELDS.flatMap((field) => {
    const deps = manifest[field];
    return isRecord(deps) ? Object.entries(deps) : [];
  });
const inspectInternalDeps = (
  ws: Workspace,
  workspaceNames: ReadonlySet<string>,
): ReadonlyArray<string> =>
  declaredDependencies(ws.manifest).flatMap(([name, spec]) =>
    workspaceNames.has(name) && spec !== 'workspace:*'
      ? [`${ws.rel}: internal dependency "${name}" must use "workspace:*"`]
      : [],
  );
const isSharedTsconfigPath = (value: unknown): value is string =>
  typeof value === 'string' && SHARED_TSCONFIG_PATH.test(value);
const extendsSharedTsconfig = (raw: string): boolean => {
  let parsed: unknown;
  try {
    parsed = globalThis.Bun.JSONC.parse(raw);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) {
    return false;
  }
  const extensions = Array.isArray(parsed.extends)
    ? parsed.extends
    : [parsed.extends];
  return (
    extensions.every((value) => typeof value === 'string') &&
    extensions.some(isSharedTsconfigPath)
  );
};
const inspectTsconfig = async (
  ws: Workspace,
): Promise<ReadonlyArray<string>> => {
  if (ws.manifest.name === SHARED_TSCONFIG_PACKAGE) {
    return [];
  }
  const raw = await readFile(join(ws.dir, 'tsconfig.json'), 'utf8').catch(
    () => null,
  );
  if (raw === null || !extendsSharedTsconfig(raw)) {
    return [`${ws.rel}: tsconfig.json must extend ${SHARED_TSCONFIG_PACKAGE}`];
  }
  return [];
};
const inspectBrowserSuite = (ws: Workspace): ReadonlyArray<string> => {
  const declared = new Set(
    declaredDependencies(ws.manifest).map(([name]) => name),
  );
  return [
    ...(hasSafePlaywrightCommand(scriptOf(ws.manifest, BROWSER_SUITE_SCRIPT))
      ? []
      : [
          `${ws.rel}: a *${BROWSER_SUITE_SUFFIX} suite requires a non-empty "${BROWSER_SUITE_SCRIPT}" script that runs playwright test or isolated-playwright`,
        ]),
    ...BROWSER_SUITE_DEPENDENCIES.filter((dep) => !declared.has(dep)).map(
      (dep) =>
        `${ws.rel}: a *${BROWSER_SUITE_SUFFIX} suite requires a direct dependency on ${dep}`,
    ),
  ];
};
export const inspectWorkspace = async (
  ws: Workspace,
  workspaceNames: ReadonlySet<string>,
  profile: StructureProfile,
) => {
  const [tsconfigProblems, hasBrowserSuite] = await Promise.all([
    inspectTsconfig(ws),
    containsBrowserSuite(ws.dir),
  ]);
  const problems = [
    ...inspectScripts(ws, profile),
    ...inspectVersionAndExports(profile, ws.rel, ws.manifest),
    ...inspectInternalDeps(ws, workspaceNames),
    ...tsconfigProblems,
    ...(hasBrowserSuite ? inspectBrowserSuite(ws) : []),
  ];
  return { problems, hasBrowserSuite };
};
