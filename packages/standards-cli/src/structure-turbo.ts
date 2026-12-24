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
  file = 'turbo.json',
): Promise<Record<string, unknown> | null> => {
  const raw = await readFile(join(consumer, file), 'utf8').catch(() => null);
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

// The gate's tasks that check behavior. Turbo replays a cached result whenever
// a task's hash is unchanged, and that hash covers only its own package's
// files unless the task depends on a task in every workspace package the
// package uses, transitively. Turborepo's "transit" task does that: Turbo
// hashes it in every package although no package defines it as a script.
// Other `dependsOn` chains such as `^build` can work too, but an override or
// narrowed `inputs` anywhere along them silently drops packages, so the check
// requires the one pattern it can verify.
const DEPENDENCY_HASHED_TASKS: ReadonlyArray<string> = [
  'check-types',
  'test',
  'test:browser',
];
const TRANSIT = 'transit';
const UPSTREAM_TRANSIT = '^transit';
// In a workspace turbo.json, this entry keeps the root's `dependsOn`.
const EXTENDS_MARKER = '$TURBO_EXTENDS$';

const taskName = (key: string): string => key.slice(key.lastIndexOf('#') + 1);

const dependsOnOf = (task: unknown): ReadonlyArray<unknown> =>
  isRecord(task) && Array.isArray(task.dependsOn) ? task.dependsOn : [];

const dependsOnTransit = (task: unknown): boolean =>
  dependsOnOf(task).some((dep) => dep === TRANSIT || dep === UPSTREAM_TRANSIT);

const isUncached = (task: unknown): boolean =>
  isRecord(task) && task.cache === false;

const transitProblems = (
  tasks: Record<string, unknown>,
): ReadonlyArray<string> => {
  const { [TRANSIT]: transit } = tasks;
  const valid =
    dependsOnOf(transit).includes(UPSTREAM_TRANSIT) &&
    isRecord(transit) &&
    !Object.hasOwn(transit, 'inputs');
  return [
    ...(valid
      ? []
      : [
          `turbo.json: define the task "${TRANSIT}" as { "dependsOn": ["${UPSTREAM_TRANSIT}"] } without "inputs"; the tasks ${DEPENDENCY_HASHED_TASKS.map((name) => `"${name}"`).join(', ')} depend on it so that their hashes cover the files of every workspace package they use`,
        ]),
    ...Object.keys(tasks)
      .filter((key) => key.includes('#') && taskName(key) === TRANSIT)
      .map(
        (key) =>
          `turbo.json: remove task "${key}"; an override of "${TRANSIT}" can drop the files of a package's dependencies from the hashes of the tasks that depend on it`,
      ),
  ];
};

const missingTransitProblem = (file: string, key: string): string =>
  `${file}: add "${TRANSIT}" to the "dependsOn" of task "${key}"; otherwise Turbo can replay its cached result after a change to a workspace package it uses`;

const isCachedGateTask = ([key, task]: [string, unknown]): boolean =>
  !key.startsWith(`${ROOT_PACKAGE}#`) &&
  DEPENDENCY_HASHED_TASKS.includes(taskName(key)) &&
  !isUncached(task);

export type TurboWorkspace = {
  readonly rel: string;
  readonly name: string | undefined;
};

// Turbo reads a workspace's task config from either file name.
const WORKSPACE_CONFIG_FILES: ReadonlyArray<string> = [
  'turbo.json',
  'turbo.jsonc',
];

const rootTaskFor = (
  rootTasks: Record<string, unknown>,
  workspaceName: string | undefined,
  key: string,
): unknown => {
  const packageKey = `${workspaceName}#${key}`;
  return workspaceName !== undefined && Object.hasOwn(rootTasks, packageKey)
    ? rootTasks[packageKey]
    : rootTasks[key];
};

const effectiveWorkspaceTask = (
  task: unknown,
  rootTask: unknown,
): { cached: boolean; deps: ReadonlyArray<unknown> } => {
  const own = isRecord(task) ? task : {};
  const ownDeps = dependsOnOf(own);
  return {
    cached: Object.hasOwn(own, 'cache')
      ? own.cache !== false
      : !isUncached(rootTask),
    deps: Object.hasOwn(own, 'dependsOn')
      ? [
          ...(ownDeps.includes(EXTENDS_MARKER) ? dependsOnOf(rootTask) : []),
          ...ownDeps,
        ]
      : dependsOnOf(rootTask),
  };
};

// A workspace config merges into the root's entry for that package per task:
// `cache` falls back to the root's, and `dependsOn` replaces the root's unless
// it lists `$TURBO_EXTENDS$`. Returns whether any of its gate tasks is cached.
const workspaceDependencyHashProblems = async (
  consumer: string,
  workspace: TurboWorkspace,
  rootTasks: Record<string, unknown>,
): Promise<{ cached: boolean; problems: ReadonlyArray<string> }> => {
  const configs = await Promise.all(
    WORKSPACE_CONFIG_FILES.map(async (fileName) => ({
      file: `${workspace.rel}/${fileName}`,
      config: await readTurboConfig(join(consumer, workspace.rel), fileName),
    })),
  );
  const found = configs.find((candidate) => candidate.config !== null);
  if (found === undefined || found.config === null) {
    return { cached: false, problems: [] };
  }
  const { file, config } = found;
  const tasks = isRecord(config.tasks) ? config.tasks : {};
  const cachedGateTasks = Object.entries(tasks).flatMap(([key, task]) => {
    if (!DEPENDENCY_HASHED_TASKS.includes(key)) {
      return [];
    }
    const effective = effectiveWorkspaceTask(
      task,
      rootTaskFor(rootTasks, workspace.name, key),
    );
    return effective.cached ? [{ key, deps: effective.deps }] : [];
  });
  return {
    cached: cachedGateTasks.length > 0,
    problems: [
      ...(Object.hasOwn(tasks, TRANSIT)
        ? [
            `${file}: remove task "${TRANSIT}"; an override of "${TRANSIT}" can drop the files of this package's dependencies from the hashes of the tasks that depend on it`,
          ]
        : []),
      ...cachedGateTasks
        .filter(({ deps }) => !dependsOnTransit({ dependsOn: deps }))
        .map(({ key }) => missingTransitProblem(file, key)),
    ],
  };
};

export const collectTurboProblems = async (
  consumer: string,
  workspaces: ReadonlyArray<TurboWorkspace> = [],
): Promise<ReadonlyArray<string>> => {
  const config = await readTurboConfig(consumer);
  if (config === null) {
    return ['turbo.json must exist and contain a JSON object'];
  }
  const tasks = isRecord(config.tasks) ? config.tasks : {};
  const workspaceResults = await Promise.all(
    workspaces.map((workspace) =>
      workspaceDependencyHashProblems(consumer, workspace, tasks),
    ),
  );
  const rootGateTasks = Object.entries(tasks).filter(isCachedGateTask);
  const needsTransit =
    rootGateTasks.length > 0 || workspaceResults.some(({ cached }) => cached);
  return [
    ...rootLintProblems(tasks),
    ...Object.keys(tasks)
      .filter(isWorkspaceLintTask)
      .map(
        (key) =>
          `turbo.json: remove task "${key}"; linting runs once at the repository root through the root tasks "${ROOT_LINT_TASK}" and "${ROOT_LINT_FIX_TASK}"`,
      ),
    ...(needsTransit ? transitProblems(tasks) : []),
    ...rootGateTasks
      .filter(([, task]) => !dependsOnTransit(task))
      .map(([key]) => missingTransitProblem('turbo.json', key)),
    ...workspaceResults.flatMap(({ problems }) => problems),
  ];
};
