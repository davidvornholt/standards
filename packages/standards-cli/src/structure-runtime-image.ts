// The last stage of an app's image copies only some of the repository. When
// the server or the migrations import a file it doesn't copy, the container
// exits at start, which nothing notices before the release, because pull
// requests don't build the image.

import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { isContainerFile, trackedFiles } from './bun-pins';
import { isContainedPath } from './contained-path';
import { type Copy, copiedPaths, parseStages } from './container-file';
import { covers } from './container-workspaces';
import { isRecord } from './github-settings-parse';
import type { Workspace } from './structure-workspace';

// The scripts that run in the container: its command, and the migrations the
// host runs before it.
const CONTAINER_SCRIPTS = ['start', 'db:migrate:deploy'];
const TYPESCRIPT_FILE = /(?:^|\s)(?<path>[\w./-]+\.tsx?)(?=\s|$)/u;
const BUILD_ROOT = /^(?:\/app\/|\.\/)/u;
const MODULE_EXTENSION = /^\.[cm]?/u;
const TRAILING_SLASH = /\/+$/u;

// What a COPY takes from the repository, also when it takes it from an earlier
// stage, where the repository lies in /app.
const repositoryPaths = ({ instruction }: Copy): ReadonlyArray<string> =>
  copiedPaths(instruction.args).paths.map((path) =>
    `${path}/`.replace(BUILD_ROOT, '').replace(TRAILING_SLASH, ''),
  );

const LOADERS = ['ts', 'tsx', 'js', 'jsx'] as const;

// A file of another kind, such as JSON, imports nothing, and one with a syntax
// error is the type check's business.
const importsOf = (file: string, source: string): ReadonlyArray<string> => {
  const extension = extname(file).replace(MODULE_EXTENSION, '');
  const loader = LOADERS.find((name) => name === extension);
  if (loader === undefined) {
    return [];
  }
  try {
    return new globalThis.Bun.Transpiler({ loader })
      .scanImports(source)
      .map(({ path }) => path);
  } catch {
    return [];
  }
};

// The repository's own files that an entry imports, directly or not. An import
// that doesn't resolve is the type check's business.
const importedFiles = async (
  consumer: string,
  entries: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const files = new Set(entries);
  const visit = async (file: string): Promise<void> => {
    const source = await readFile(join(consumer, file), 'utf8').catch(() => '');
    const found = importsOf(file, source).flatMap((imported) => {
      try {
        const path = globalThis.Bun.resolveSync(
          imported,
          dirname(join(consumer, file)),
        );
        const own = path.startsWith(`${consumer}/`)
          ? path.slice(consumer.length + 1)
          : '';
        return own === '' || own.includes('node_modules/') || files.has(own)
          ? []
          : [own];
      } catch {
        return [];
      }
    });
    for (const path of found) {
      files.add(path);
    }
    await Promise.all(found.map(visit));
  };
  await Promise.all(entries.map(visit));
  return [...files].sort((left, right) => left.localeCompare(right));
};

const entriesOf = (workspace: Workspace): ReadonlyArray<string> => {
  const { scripts } = workspace.manifest;
  return CONTAINER_SCRIPTS.flatMap((name) => {
    const script = isRecord(scripts) ? scripts[name] : undefined;
    const path =
      typeof script === 'string'
        ? TYPESCRIPT_FILE.exec(script)?.groups?.path
        : undefined;
    return path === undefined ? [] : [join(workspace.rel, path)];
  });
};

export const collectRuntimeImageProblems = async (
  consumer: string,
  workspaces: ReadonlyArray<Workspace>,
): Promise<ReadonlyArray<string>> => {
  const containerFiles = (trackedFiles(consumer) ?? []).filter(
    (path) =>
      isContainerFile(basename(path)) &&
      isContainedPath(consumer, path, 'file'),
  );
  const problems = await Promise.all(
    containerFiles.map(async (path) => {
      const text = await readFile(join(consumer, path), 'utf8');
      const copied =
        parseStages(text.split('\n')).at(-1)?.all.flatMap(repositoryPaths) ??
        [];
      const isCopied = (file: string): boolean =>
        copied.some((source) => covers(source, file));
      const entries = workspaces
        .filter(({ rel }) => isCopied(`${rel}/package.json`))
        .flatMap(entriesOf);
      const files = await importedFiles(consumer, entries);
      return files
        .filter((file) => !isCopied(file))
        .map(
          (file) =>
            `${path}: the last stage doesn't copy ${file}, which ${entries.join(' or ')} needs; without it the script fails in the container, so copy it`,
        );
    }),
  );
  return problems.flat();
};
