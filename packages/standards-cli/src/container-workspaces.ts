// A container build that runs `bun install` with bun.lock on a pruned copy of
// the workspace, one that copies only some workspace manifests, fails unless it
// copies every workspace that a copied one depends on. A stage that copies
// them by name breaks when sync adds a canonical package that another depends
// on, or removes one, and pull-request CI doesn't build the image. So sync adds
// and removes those COPY lines for the packages it syncs, and `check` reports a
// stage that misses a needed workspace or copies one that doesn't exist.

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isContainerFile, trackedFiles } from './bun-pins';
import { isContainedPath } from './contained-path';
import { type Copy, parseStages, type Stage } from './container-file';
import { isRecord } from './github-settings-parse';
import type { Workspace } from './structure-workspace';

type ByName = { readonly dir: string; readonly copy: Copy };

const GLOB_CHARS = /[*?[]/u;
const SYNCED_MANIFEST = /^(?<dir>packages\/[^/]+)\/package\.json$/u;
const MANIFEST = '/package.json';
const UNCHECKABLE_SOURCE = /\$|:\/\//u;
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

// Whether a COPY of `source` copies the file at `path`.
export const covers = (source: string, path: string): boolean =>
  source === '' ||
  source === path ||
  path.startsWith(`${source}/`) ||
  (GLOB_CHARS.test(source) && new globalThis.Bun.Glob(source).match(path));

const copiesManifest = (stage: Stage, dir: string): boolean =>
  stage.available.some(({ sources }) =>
    sources.some((source) => covers(source, `${dir}${MANIFEST}`)),
  );

// The workspace manifests that `copies` copy by their exact path.
const manifestsByName = (copies: ReadonlyArray<Copy>): ReadonlyArray<ByName> =>
  copies.flatMap((copy) =>
    copy.sources.flatMap((source) =>
      source.endsWith(MANIFEST) && !GLOB_CHARS.test(source)
        ? [{ dir: source.slice(0, -MANIFEST.length), copy }]
        : [],
    ),
  );

const containerFiles = (
  dir: string,
  exclude: ReadonlySet<string>,
): ReadonlyArray<string> | null =>
  trackedFiles(dir)?.filter(
    (path) =>
      !exclude.has(path) &&
      isContainerFile(basename(path)) &&
      isContainedPath(dir, path, 'file'),
  ) ?? null;

const dependencyNames = (
  manifest: Record<string, unknown>,
): ReadonlyArray<string> =>
  DEPENDENCY_FIELDS.flatMap((field) => {
    const dependencies = manifest[field];
    return isRecord(dependencies) ? Object.keys(dependencies) : [];
  });

// Bun installs a pruned workspace as long as it keeps every workspace that a
// remaining one depends on, so these are the workspaces a stage misses.
const missingWorkspaces = (
  stage: Stage,
  workspaces: ReadonlyArray<Workspace>,
): ReadonlyArray<string> => {
  const named = new Map(
    workspaces.flatMap((ws) =>
      typeof ws.manifest.name === 'string' ? [[ws.manifest.name, ws]] : [],
    ),
  );
  const queue = workspaces.filter((ws) => copiesManifest(stage, ws.rel));
  const required = new Set(queue.map((ws) => ws.rel));
  for (let ws = queue.pop(); ws !== undefined; ws = queue.pop()) {
    for (const name of dependencyNames(ws.manifest)) {
      const dependency = named.get(name);
      if (dependency !== undefined && !required.has(dependency.rel)) {
        required.add(dependency.rel);
        queue.push(dependency);
      }
    }
  }
  return [...required]
    .filter((rel) => !copiesManifest(stage, rel))
    .sort((left, right) => left.localeCompare(right));
};

const stageProblems = (
  consumer: string,
  path: string,
  stage: Stage,
  workspaces: ReadonlyArray<Workspace>,
): ReadonlyArray<string> => {
  const where = `${path}: the stage on line ${stage.line}`;
  const missing = (
    stage.installs ? missingWorkspaces(stage, workspaces) : []
  ).map(
    (dir) =>
      `${where} runs bun install but doesn't copy ${dir}${MANIFEST}, which a copied workspace depends on, so the install fails; copy it like the other workspace manifests, as \`standards sync\` does for synced packages`,
  );
  // A source with a variable or a URL can't be checked here, and one that
  // exists next to the container file may belong to a build context there.
  const absent = manifestsByName(stage.copies)
    .filter(
      ({ dir }) =>
        !(
          UNCHECKABLE_SOURCE.test(dir) ||
          existsSync(join(consumer, dir, MANIFEST)) ||
          existsSync(join(consumer, dirname(path), dir, MANIFEST))
        ),
    )
    .map(
      ({ dir }) =>
        `${where} copies ${dir}${MANIFEST}, which doesn't exist, so the image build fails; remove that COPY`,
    );
  return [...missing, ...absent];
};

// Reports each stage of the repository's container files that copies a
// workspace manifest that doesn't exist, or runs `bun install` without the
// manifest of a workspace that a copied workspace depends on.
export const collectContainerWorkspaceProblems = async (
  consumer: string,
  workspaces: ReadonlyArray<Workspace>,
): Promise<ReadonlyArray<string>> => {
  const files = containerFiles(consumer, new Set()) ?? [];
  const problems = await Promise.all(
    files.map(async (path) => {
      const lines = (await readFile(join(consumer, path), 'utf8')).split('\n');
      return parseStages(lines).flatMap((stage) =>
        stageProblems(consumer, path, stage, workspaces),
      );
    }),
  );
  return problems.flat();
};

const syncedPackageDirs = (
  files: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  files
    .flatMap((path) => SYNCED_MANIFEST.exec(path)?.groups?.dir ?? [])
    .sort((left, right) => left.localeCompare(right));

type Packages = {
  readonly workspaces: ReadonlyArray<Workspace>;
  readonly synced: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
};

type Edits = {
  readonly drop: Set<number>;
  // Lines to insert after a line index; -1 inserts before the first line.
  readonly insert: Map<number, Array<string>>;
  readonly added: Array<string>;
  readonly removed: Array<string>;
  // `<line>:<dir>` of each planned insertion.
  readonly planned: Set<string>;
};

// The COPY of a missing synced package, shaped like the neighbor it follows,
// or like the first one when none sorts before it.
const planCopy = (
  lines: ReadonlyArray<string>,
  neighbors: ReadonlyArray<ByName>,
  dir: string,
  edits: Edits,
): void => {
  const before = neighbors.filter((neighbor) => neighbor.dir < dir).at(-1);
  const template = before ?? neighbors[0];
  if (template === undefined) {
    return;
  }
  const { first, last } = template.copy.instruction;
  const copied = lines
    .slice(first, last + 1)
    .map((line) => line.replaceAll(`${template.dir}/`, `${dir}/`));
  const at = before === undefined ? first - 1 : last;
  // Stages that start from the same parent need the same lines there once.
  if (edits.planned.has(`${at}:${dir}`)) {
    return;
  }
  edits.planned.add(`${at}:${dir}`);
  edits.insert.set(at, [...(edits.insert.get(at) ?? []), ...copied]);
  edits.added.push(dir);
};

const planStage = (
  lines: ReadonlyArray<string>,
  stage: Stage,
  { workspaces, synced, removed }: Packages,
  edits: Edits,
): void => {
  const single = ({ copy }: ByName): boolean => copy.sources.length === 1;
  const isSynced = ({ dir }: ByName): boolean => synced.includes(dir);
  const isRemoved = ({ dir }: ByName): boolean => removed.includes(dir);
  const own = manifestsByName(stage.copies).filter(single);
  for (const { dir, copy } of own.filter(isRemoved)) {
    const { first, last } = copy.instruction;
    for (let line = first; line <= last; line += 1) {
      edits.drop.add(line);
    }
    edits.removed.push(dir);
  }
  if (!stage.installs) {
    return;
  }
  const kept = manifestsByName(stage.available)
    .filter(single)
    .filter((b) => !isRemoved(b));
  const neighbors = kept.some(isSynced) ? kept.filter(isSynced) : kept;
  for (const dir of missingWorkspaces(stage, workspaces)) {
    if (synced.includes(dir)) {
      planCopy(lines, neighbors, dir, edits);
    }
  }
};

// Drops each stage's COPY of a removed package's manifest, and adds a COPY to
// each stage that installs without a synced package a copied workspace needs.
export const editContainerFile = (
  text: string,
  packages: Packages,
): {
  readonly text: string;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
} => {
  const lines = text.split('\n');
  const edits: Edits = {
    drop: new Set(),
    insert: new Map(),
    added: [],
    removed: [],
    planned: new Set(),
  };
  for (const stage of parseStages(lines)) {
    planStage(lines, stage, packages, edits);
  }
  const out = [...(edits.insert.get(-1) ?? [])];
  for (const [index, line] of lines.entries()) {
    if (!edits.drop.has(index)) {
      out.push(line);
    }
    out.push(...(edits.insert.get(index) ?? []));
  }
  return { text: out.join('\n'), added: edits.added, removed: edits.removed };
};

const manifestList = (dirs: ReadonlyArray<string>): string =>
  [...new Set(dirs)].map((dir) => `${dir}${MANIFEST}`).join(', ');

const syncFile = async (
  consumer: string,
  path: string,
  packages: Packages,
  dryRun: boolean,
): Promise<ReadonlyArray<string>> => {
  const before = await readFile(join(consumer, path), 'utf8');
  const edit = editContainerFile(before, packages);
  if (edit.text === before) {
    return [];
  }
  if (!dryRun) {
    await writeFile(join(consumer, path), edit.text);
  }
  return [
    ...(edit.added.length > 0
      ? [
          `  ${dryRun ? 'would copy' : 'copied'} ${manifestList(edit.added)} before bun install in ${path}`,
        ]
      : []),
    ...(edit.removed.length > 0
      ? [
          `  ${dryRun ? 'would remove' : 'removed'} the COPY of ${manifestList(edit.removed)} from ${path}`,
        ]
      : []),
  ];
};

// After a sync, adds the COPY of each synced package's manifest that a stage
// needs to install, and drops the COPY of a package an earlier sync managed
// and this one removed. `managed` lists the files this sync
// manages and `previous` the files the last one did. Returns the report lines.
export const syncContainerWorkspaceCopies = async ({
  consumer,
  workspaces,
  managed,
  previous,
  dryRun,
}: {
  readonly consumer: string;
  readonly workspaces: ReadonlyArray<Workspace>;
  readonly managed: ReadonlyArray<string>;
  readonly previous: ReadonlyArray<string>;
  readonly dryRun: boolean;
}): Promise<ReadonlyArray<string>> => {
  const synced = syncedPackageDirs(managed);
  const removed = syncedPackageDirs(previous).filter(
    (dir) =>
      !(synced.includes(dir) || existsSync(join(consumer, dir, MANIFEST))),
  );
  if (synced.length === 0 && removed.length === 0) {
    return [];
  }
  const files = containerFiles(consumer, new Set(managed));
  if (files === null) {
    return [
      `  left container files as they are: ${consumer} isn't a git checkout, so sync can't list its files`,
    ];
  }
  const reports = await Promise.all(
    files.map((path) =>
      syncFile(consumer, path, { workspaces, synced, removed }, dryRun),
    ),
  );
  return reports.flat();
};
