import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from './github-settings-parse';

// The root gate runs `turbo run lint` and `turbo run lint:fix`, and Turbo runs
// a root package.json script only through a task registered as `//#<name>`.
// A plain `lint` task targets workspace scripts, which workspaces never
// declare, so Turbo runs nothing and the gate passes without linting. A cache
// hit also skips Biome: narrowed `//#lint` inputs let CI replay main's cached
// pass after a linted file changes, and a cached `//#lint:fix` replays instead
// of fixing.
const ROOT_LINT_TASK = '//#lint';
const ROOT_LINT_FIX_TASK = '//#lint:fix';
const LINT_TASK_NAMES: ReadonlyArray<string> = ['lint', 'lint:fix'];
const ROOT_PACKAGE = '//';

const readTurboConfig = async (
  consumer: string,
): Promise<Record<string, unknown> | null> => {
  const raw = await readFile(join(consumer, 'turbo.json'), 'utf8').catch(
    () => null,
  );
  if (raw === null) {
    return null;
  }
  try {
    // Turbo accepts comments and trailing commas in turbo.json.
    const parsed: unknown = globalThis.Bun.JSONC.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// Matches `lint`, `lint:fix`, and `<package>#lint(:fix)` overrides, but not
// the root `//#` tasks.
const isWorkspaceLintTask = (key: string): boolean => {
  const separator = key.lastIndexOf('#');
  const owner = separator === -1 ? null : key.slice(0, separator);
  return (
    owner !== ROOT_PACKAGE && LINT_TASK_NAMES.includes(key.slice(separator + 1))
  );
};

const rootLintProblems = (
  tasks: Record<string, unknown>,
): ReadonlyArray<string> => {
  const { [ROOT_LINT_TASK]: lint, [ROOT_LINT_FIX_TASK]: lintFix } = tasks;
  return [
    ...(isRecord(lint)
      ? []
      : [
          `turbo.json: define the root task "${ROOT_LINT_TASK}" as { "outputs": [] }; Turbo runs the root "lint" script only through that task, so without it turbo run lint never runs Biome`,
        ]),
    ...(isRecord(lint) && Object.hasOwn(lint, 'inputs')
      ? [
          `turbo.json: remove "inputs" from the root task "${ROOT_LINT_TASK}"; the default inputs cover every file Biome checks, and a narrower set replays a cached pass after a linted file changes`,
        ]
      : []),
    ...(isRecord(lintFix)
      ? []
      : [
          `turbo.json: define the root task "${ROOT_LINT_FIX_TASK}" as { "cache": false, "outputs": [] }; Turbo runs the root "lint:fix" script only through that task, so without it turbo run lint:fix never runs Biome`,
        ]),
    ...(isRecord(lintFix) && lintFix.cache !== false
      ? [
          `turbo.json: set "cache": false on the root task "${ROOT_LINT_FIX_TASK}"; a cache hit replays the previous output instead of running Biome's fixes`,
        ]
      : []),
  ];
};

// The gate's tasks that check behavior. A cached result of one is replayed
// whenever its hash is unchanged, and the hash covers only the package's own
// files unless the task depends on a task in every workspace package it uses.
const DEPENDENCY_HASHED_TASKS: ReadonlyArray<string> = [
  'check-types',
  'test',
  'test:browser',
];

const taskName = (key: string): string => key.slice(key.lastIndexOf('#') + 1);

const dependsOnOf = (task: unknown): ReadonlyArray<string> =>
  isRecord(task) && Array.isArray(task.dependsOn)
    ? task.dependsOn.filter((dep): dep is string => typeof dep === 'string')
    : [];

// Whether the task's hash covers the files of every workspace package its
// package depends on, directly or transitively. That holds when it depends on
// `^X` and X in turn depends on `^X` (Turbo hashes X in every package even
// where no package defines an X script, which is what a "transit" task relies
// on) or on another task with this property, or when it depends on a task of
// its own package that has this property.
const hashesDependencies = (
  tasks: Record<string, unknown>,
  key: string,
  visited: ReadonlySet<string> = new Set(),
): boolean => {
  if (visited.has(key)) {
    return false;
  }
  const seen = new Set([...visited, key]);
  const separator = key.lastIndexOf('#');
  const owner = separator === -1 ? '' : key.slice(0, separator + 1);
  return dependsOnOf(tasks[key]).some((dep) => {
    if (dep.startsWith('^')) {
      const name = dep.slice(1);
      return (
        Object.hasOwn(tasks, name) &&
        (dependsOnOf(tasks[name]).includes(dep) ||
          hashesDependencies(tasks, name, seen))
      );
    }
    if (dep.startsWith('//#')) {
      return false;
    }
    const target = dep.includes('#') ? dep : `${owner}${dep}`;
    return hashesDependencies(
      tasks,
      Object.hasOwn(tasks, target) ? target : taskName(target),
      seen,
    );
  });
};

const dependencyHashProblems = (
  tasks: Record<string, unknown>,
): ReadonlyArray<string> =>
  Object.entries(tasks)
    .filter(
      ([key, task]) =>
        !key.startsWith(`${ROOT_PACKAGE}#`) &&
        DEPENDENCY_HASHED_TASKS.includes(taskName(key)) &&
        !(isRecord(task) && task.cache === false) &&
        !hashesDependencies(tasks, key),
    )
    .map(
      ([key]) =>
        `turbo.json: make task "${key}" depend on the workspace packages it uses, for example with "dependsOn": ["transit"] and a task "transit": { "dependsOn": ["^transit"] } that no package defines as a script; otherwise Turbo replays its cached result after a change to such a package`,
    );

export const collectTurboProblems = async (
  consumer: string,
): Promise<ReadonlyArray<string>> => {
  const config = await readTurboConfig(consumer);
  if (config === null) {
    return ['turbo.json must exist and contain a JSON object'];
  }
  const tasks = isRecord(config.tasks) ? config.tasks : {};
  return [
    ...rootLintProblems(tasks),
    ...Object.keys(tasks)
      .filter(isWorkspaceLintTask)
      .map(
        (key) =>
          `turbo.json: remove task "${key}"; linting runs once at the repository root through the root tasks "${ROOT_LINT_TASK}" and "${ROOT_LINT_FIX_TASK}"`,
      ),
    ...dependencyHashProblems(tasks),
  ];
};
