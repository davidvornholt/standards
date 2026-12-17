import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { isRecord } from './github-settings-parse';
import type { ManagedEntry } from './managed-files';
import { parseYaml } from './yaml-parse';

const YAML_FILE = /\.ya?ml$/u;
const yamlFiles = async (root: string, rel: string): Promise<Array<string>> => {
  if (!existsSync(join(root, rel))) {
    return [];
  }
  const entries = await readdir(join(root, rel), { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) => {
        const path = `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          return yamlFiles(root, path);
        }
        return Promise.resolve(
          entry.isFile() && YAML_FILE.test(path) ? [path] : [],
        );
      }),
    )
  ).flat();
};
const localActions = (value: unknown): Array<string> => {
  if (Array.isArray(value)) {
    return value.flatMap(localActions);
  }
  if (!isRecord(value)) {
    return [];
  }
  const reference = value.uses;
  return [
    ...(typeof reference === 'string' && reference.startsWith('./')
      ? [posix.normalize(reference)]
      : []),
    ...Object.values(value).flatMap(localActions),
  ];
};
export const collectActionProblems = async (
  consumer: string,
  incoming: ReadonlyMap<string, ManagedEntry> = new Map(),
): Promise<Array<string>> => {
  const visited = new Set<string>();
  const visit = async (path: string): Promise<Array<string>> => {
    if (visited.has(path)) {
      return [];
    }
    visited.add(path);
    const source = incoming.get(path)?.absolutePath ?? join(consumer, path);
    const parsed = parseYaml(await readFile(source, 'utf8'), path);
    if (parsed.problem !== null) {
      return [parsed.problem];
    }
    const nested = await Promise.all(
      localActions(parsed.value).map(async (directory) => {
        if (directory === '..' || directory.startsWith('../')) {
          return [`${path} references a local action outside the repository`];
        }
        const paths = ['action.yml', 'action.yaml']
          .map((filename) => posix.join(directory, filename))
          .filter(
            (target) =>
              incoming.has(target) || existsSync(join(consumer, target)),
          );
        return (await Promise.all(paths.map(visit))).flat();
      }),
    );
    return nested.flat();
  };
  return (
    await Promise.all((await yamlFiles(consumer, '.github')).map(visit))
  ).flat();
};
