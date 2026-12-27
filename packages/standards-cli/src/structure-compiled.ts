// A program built with `bun build --compile` loads `.env` and `bunfig.toml`
// from the folder it is started in, unless the build turns that off. A
// repository someone else wrote could then run its own code through the
// program, or change its settings.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { trackedFiles } from './bun-pins';
import { isContainedPath } from './contained-path';
import { isRecord } from './github-settings-parse';
import type { Workspace } from './structure-workspace';

const COMMAND_SEPARATOR = /&&|\|\||;/u;
const COMPILE_COMMAND = /\bbun\s+build\b.*\s--compile(?=\s|$)/u;
const COMMAND_FLAGS = [
  '--no-compile-autoload-dotenv',
  '--no-compile-autoload-bunfig',
];
const TYPESCRIPT = /(?<!\.d|\.test)\.[cm]?tsx?$/u;
const BUILD_CALL = /\bBun\.build\s*\(/gu;
const COMPILE_OPTION = /\bcompile\s*:(?!\s*false\b)/u;
const CALL_OPTIONS = [
  /\bautoloadDotenv\s*:\s*false\b/u,
  /\bautoloadBunfig\s*:\s*false\b/u,
];

export const loadsFilesWhenCompiled = (script: string): boolean =>
  script
    .split(COMMAND_SEPARATOR)
    .some(
      (command) =>
        COMPILE_COMMAND.test(command) &&
        COMMAND_FLAGS.some((flag) => !command.includes(flag)),
    );

export const buildCallLoadsFiles = (source: string): boolean =>
  source
    .split(BUILD_CALL)
    .slice(1)
    .some(
      (call) =>
        COMPILE_OPTION.test(call) &&
        CALL_OPTIONS.some((option) => !option.test(call)),
    );

const REASON =
  'so the compiled program loads .env and bunfig.toml from whatever folder it is started in, which lets a foreign repository run code through it';

const scriptProblems = (workspace: Workspace): ReadonlyArray<string> => {
  const { scripts } = workspace.manifest;
  return Object.entries(isRecord(scripts) ? scripts : {}).flatMap(
    ([name, script]) =>
      typeof script === 'string' && loadsFilesWhenCompiled(script)
        ? [
            `${workspace.rel}/package.json: script "${name}" runs bun build --compile without ${COMMAND_FLAGS.join(' and ')}, ${REASON}`,
          ]
        : [],
  );
};

export const collectCompiledProgramProblems = async (
  consumer: string,
  workspaces: ReadonlyArray<Workspace>,
): Promise<ReadonlyArray<string>> => {
  const sources = (trackedFiles(consumer) ?? []).filter(
    (path) =>
      TYPESCRIPT.test(path) &&
      workspaces.some((workspace) => path.startsWith(`${workspace.rel}/`)) &&
      isContainedPath(consumer, path, 'file'),
  );
  const callProblems = await Promise.all(
    sources.map(async (path) => {
      const source = await readFile(join(consumer, path), 'utf8').catch(
        () => '',
      );
      return buildCallLoadsFiles(source)
        ? [
            `${path}: Bun.build compiles without autoloadDotenv: false and autoloadBunfig: false, ${REASON}`,
          ]
        : [];
    }),
  );
  return [...workspaces.flatMap(scriptProblems), ...callProblems.flat()];
};
