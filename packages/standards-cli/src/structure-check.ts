import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isContainedPath } from './contained-path';
import { collectContainerWorkspaceProblems } from './container-workspaces';
import { collectActionProblems } from './github-actions';
import { isRecord } from './github-settings-parse';
import { readJsonFile } from './json-file';
import { collectShellStatusProblems } from './shell-status';
import { collectBunVersionProblems } from './structure-bun-version';
import { collectCompiledProgramProblems } from './structure-compiled';
import { collectMigrationProblems } from './structure-migrations';
import {
  BROWSER_SUITE_SCRIPT,
  missingPublishedCliProblems,
  rootScriptExpectations,
  type StructureProfile,
} from './structure-profile';
import { collectRuntimeImageProblems } from './structure-runtime-image';
import { filteredTurboAliasProblem, hasSafeCommands } from './structure-script';
import { collectCiSecretsProblems } from './structure-secrets';
import { collectTurboProblems } from './structure-turbo';
import { inspectWorkspace, type Workspace } from './structure-workspace';

const ROOT_FIXED_SCRIPTS = new Set([
  ...'standards,check,check:fix,lint,lint:fix,fmt,fmt:check'.split(','),
  BROWSER_SUITE_SCRIPT,
]);
// Without glob characters, because the shell would expand them.
const IGNORED_PATH = / --ignore-pattern=[\w./-]+(?= |$)/gu;
const GLOB_SUFFIX = '/*';
const WORKSPACES_REQUIREMENT =
  'package.json: "workspaces" must be a non-empty array of literal paths or one-level "<dir>/*" patterns';

type ResolvedPattern = {
  readonly dirs: ReadonlyArray<string>;
  readonly problem: string | null;
};
type WorkspacePatterns = {
  readonly patterns: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
};
const isSafeWorkspacePath = (pattern: string): boolean =>
  pattern.trim() !== '' &&
  pattern === pattern.trim() &&
  !isAbsolute(pattern) &&
  !pattern.includes('\\') &&
  pattern
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
const workspacePatternsOf = (
  root: Record<string, unknown>,
): WorkspacePatterns => {
  const { workspaces } = root;
  if (!Array.isArray(workspaces) || workspaces.length === 0) {
    return { patterns: [], problems: [WORKSPACES_REQUIREMENT] };
  }
  const patterns: Array<string> = [];
  const problems: Array<string> = [];
  for (const [index, pattern] of workspaces.entries()) {
    if (typeof pattern !== 'string') {
      problems.push(`package.json: workspaces[${index}] must be a string`);
    } else if (isSafeWorkspacePath(pattern)) {
      patterns.push(pattern);
    } else {
      problems.push(
        `package.json: unsafe workspaces pattern "${pattern}"; use a relative path without "." or ".." segments`,
      );
    }
  }
  return { patterns, problems };
};
const resolvePattern = async (
  consumer: string,
  pattern: string,
): Promise<ResolvedPattern> => {
  if (
    pattern.endsWith(GLOB_SUFFIX) &&
    !pattern.slice(0, -GLOB_SUFFIX.length).includes('*')
  ) {
    const base = pattern.slice(0, -GLOB_SUFFIX.length);
    const entries = await readdir(join(consumer, base), {
      withFileTypes: true,
    }).catch((error: unknown) =>
      isRecord(error) && error.code === 'ENOENT' ? [] : null,
    );
    if (entries === null) {
      return {
        dirs: [],
        problem: `package.json: cannot read workspace directory "${base}" declared by "${pattern}"`,
      };
    }
    return {
      dirs: entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${base}/${entry.name}`),
      problem: null,
    };
  }
  if (pattern.includes('*')) {
    return {
      dirs: [],
      problem: `package.json: unsupported workspaces pattern "${pattern}"; use "<dir>/*" or a literal path`,
    };
  }
  return { dirs: [pattern], problem: null };
};
type LoadedWorkspace = {
  readonly workspace: Workspace | null;
  readonly problem: string | null;
};
const loadWorkspace = async (
  consumer: string,
  rel: string,
): Promise<LoadedWorkspace> => {
  const path = join(consumer, rel, 'package.json');
  if (!existsSync(path)) {
    return { workspace: null, problem: null };
  }
  if (!isContainedPath(consumer, `${rel}/package.json`, 'file')) {
    return {
      workspace: null,
      problem: `${rel}: package.json must be a contained regular file; symlinked paths are not allowed`,
    };
  }
  const manifest = await readJsonFile(path);
  if (manifest === null) {
    return {
      workspace: null,
      problem: `${rel}: package.json must contain a JSON object`,
    };
  }
  return {
    workspace: { rel, dir: join(consumer, rel), manifest },
    problem: null,
  };
};
// The workspaces the root manifest declares, with the problems that keep
// any of them from loading.
const readWorkspaces = async (
  consumer: string,
  root: Record<string, unknown>,
): Promise<{
  readonly workspaces: ReadonlyArray<Workspace>;
  readonly problems: ReadonlyArray<string>;
}> => {
  const declaration = workspacePatternsOf(root);
  const resolved = await Promise.all(
    declaration.patterns.map((pattern) => resolvePattern(consumer, pattern)),
  );
  const rels = [...new Set(resolved.flatMap((r) => r.dirs))].sort();
  const loaded = await Promise.all(
    rels.map((rel) => loadWorkspace(consumer, rel)),
  );
  return {
    workspaces: loaded.flatMap((l) =>
      l.workspace === null ? [] : [l.workspace],
    ),
    problems: [
      ...declaration.problems,
      ...resolved.flatMap((r) => (r.problem === null ? [] : [r.problem])),
      ...loaded.flatMap((l) => (l.problem === null ? [] : [l.problem])),
    ],
  };
};

// The workspaces that load, or none without a readable root manifest.
export const listWorkspaces = async (
  consumer: string,
): Promise<ReadonlyArray<Workspace>> => {
  const root = await readJsonFile(join(consumer, 'package.json'));
  return root === null ? [] : (await readWorkspaces(consumer, root)).workspaces;
};

const inspectRootScripts = (
  root: Record<string, unknown>,
  profile: StructureProfile,
  hasBrowserSuite: boolean,
): ReadonlyArray<string> => {
  const scripts = isRecord(root.scripts) ? root.scripts : {};
  const expectations = rootScriptExpectations(profile, hasBrowserSuite);
  const gateProblems = expectations.flatMap((expectation) => {
    const { name, commands, exact, skipsFiles } = expectation;
    const { [name]: script } = scripts;
    const requirement = `${commands.join(' && ')}${skipsFiles === true ? ', which --ignore-pattern=<path> options may follow' : ''}`;
    return typeof script === 'string' &&
      hasSafeCommands(
        skipsFiles === true ? script.replaceAll(IGNORED_PATH, '') : script,
        commands,
        exact,
      )
      ? []
      : [
          `package.json: root script "${name}" must run ${exact ? 'exactly ' : ''}${requirement}`,
        ];
  });
  const aliasProblems = Object.entries(scripts).flatMap(([name, script]) => {
    if (ROOT_FIXED_SCRIPTS.has(name) || typeof script !== 'string') {
      return [];
    }
    const problem = filteredTurboAliasProblem(name, script);
    return problem === null ? [] : [problem];
  });
  return [...gateProblems, ...aliasProblems];
};

export const collectCiProblems = async (
  consumer: string,
): Promise<ReadonlyArray<string>> =>
  (
    await Promise.all([
      collectCiSecretsProblems(consumer),
      collectActionProblems(consumer),
      collectShellStatusProblems(consumer),
    ])
  ).flat();

export const collectStructureProblems = async (
  consumer: string,
  profile: StructureProfile,
): Promise<ReadonlyArray<string>> => {
  const [root, ciProblems] = await Promise.all([
    readJsonFile(join(consumer, 'package.json')),
    collectCiProblems(consumer),
  ]);
  if (root === null) {
    return [
      'package.json must exist and contain a JSON object',
      ...(await collectTurboProblems(consumer)),
      ...ciProblems,
    ];
  }
  const { workspaces, problems: workspaceProblems } = await readWorkspaces(
    consumer,
    root,
  );
  const turboProblems = await collectTurboProblems(
    consumer,
    workspaces.map((ws) => ({
      rel: ws.rel,
      name: typeof ws.manifest.name === 'string' ? ws.manifest.name : undefined,
    })),
  );
  const workspaceNames = new Set(
    workspaces
      .map((ws) => ws.manifest.name)
      .filter((name): name is string => typeof name === 'string'),
  );
  const inspections = await Promise.all(
    workspaces.map((ws) => inspectWorkspace(ws, workspaceNames, profile)),
  );
  const containerProblems = await collectContainerWorkspaceProblems(
    consumer,
    workspaces,
  );
  const migrationProblems = await collectMigrationProblems(workspaces);
  const compiledProblems = await collectCompiledProgramProblems(
    consumer,
    workspaces,
  );
  const imageProblems = await collectRuntimeImageProblems(consumer, workspaces);
  const hasBrowserSuite = inspections.some((i) => i.hasBrowserSuite);
  return [
    ...workspaceProblems,
    ...missingPublishedCliProblems(profile, workspaces),
    ...collectBunVersionProblems(root),
    ...inspectRootScripts(root, profile, hasBrowserSuite),
    ...turboProblems,
    ...inspections.flatMap((i) => [...i.problems]),
    ...containerProblems,
    ...migrationProblems,
    ...compiledProblems,
    ...imageProblems,
    ...ciProblems,
  ];
};
