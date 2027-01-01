// A Bun consumer runs the standards CLI from the commit its
// sync-standards.lock records, through the synced standards.sh, as a core
// consumer does. A CLI installed from npm would lag behind the synced files
// whenever merged CLI changes wait for a release. Sync moves a consumer that
// still installs the npm package over, and check requires the new wiring.

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isContainedPath } from './contained-path';
import { isRecord } from './github-settings-parse';
import { hasSafeCommand } from './structure-script';

export const STANDARDS_SCRIPT =
  'bash .agents/skills/standards-sync/scripts/standards.sh';
export const STANDARDS_CHECK = 'bun run standards check';
const PACKAGE = '@davidvornholt/standards';
const GATE_SCRIPTS = ['check', 'check:fix'] as const;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies'] as const;
// `standards check` as a whole command of a script, between `&&` separators.
const INSTALLED_CHECK =
  /(?<=^|&&)(?<before>\s*)standards\s+check(?=\s*(?:&&|$))/gu;

export const standardsScriptProblems = (
  manifest: Record<string, unknown>,
): ReadonlyArray<string> => {
  const scripts = isRecord(manifest.scripts) ? manifest.scripts : {};
  const problems: Array<string> = [];
  if (scripts.standards !== STANDARDS_SCRIPT) {
    problems.push(
      `package.json script "standards" must be exactly "${STANDARDS_SCRIPT}"`,
    );
  }
  for (const name of GATE_SCRIPTS) {
    const script = scripts[name];
    if (
      typeof script !== 'string' ||
      !hasSafeCommand(script, STANDARDS_CHECK)
    ) {
      problems.push(
        `package.json script "${name}" must run ${STANDARDS_CHECK}`,
      );
    }
  }
  return problems;
};

const dropPackage = (manifest: Record<string, unknown>): Array<string> =>
  DEPENDENCY_FIELDS.flatMap((field) => {
    const dependencies = manifest[field];
    if (!(isRecord(dependencies) && PACKAGE in dependencies)) {
      return [];
    }
    manifest[field] = Object.fromEntries(
      Object.entries(dependencies).filter(([name]) => name !== PACKAGE),
    );
    return [`remove ${PACKAGE} from ${field}`];
  });

const moveScripts = (scripts: Record<string, unknown>): Array<string> => {
  const changes: Array<string> = [];
  // The npm package's bin also ran when the script was absent.
  if (scripts.standards === 'standards' || scripts.standards === undefined) {
    scripts.standards = STANDARDS_SCRIPT;
    changes.push('point the "standards" script at standards.sh');
  }
  for (const name of GATE_SCRIPTS) {
    const script = scripts[name];
    const moved =
      typeof script === 'string'
        ? script.replace(INSTALLED_CHECK, `$<before>${STANDARDS_CHECK}`)
        : script;
    if (moved !== script) {
      scripts[name] = moved;
      changes.push(`make the "${name}" script run ${STANDARDS_CHECK}`);
    }
  }
  return changes;
};

// A manifest that is a link outside the repository stays as it is, so sync
// never writes through it.
const readManifest = async (
  consumer: string,
  path: string,
): Promise<Record<string, unknown> | null> => {
  if (!(
    existsSync(path) && isContainedPath(consumer, 'package.json', 'file')
  )) {
    return null;
  }
  try {
    const manifest: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isRecord(manifest) ? manifest : null;
  } catch {
    return null;
  }
};

// Rewrites the root manifest of a consumer that installs the CLI from npm:
// the `standards` script runs standards.sh, the gate scripts call it, and the
// package leaves the dependencies. The caller refreshes bun.lock. Returns what
// changed, and changes nothing in a manifest it can't read.
export const moveToLockedCli = async ({
  consumer,
  dryRun,
}: {
  readonly consumer: string;
  readonly dryRun: boolean;
}): Promise<ReadonlyArray<string>> => {
  const path = join(consumer, 'package.json');
  const manifest = await readManifest(consumer, path);
  if (manifest === null) {
    return [];
  }
  const { scripts } = manifest;
  const changes = [
    ...dropPackage(manifest),
    ...(isRecord(scripts) ? moveScripts(scripts) : []),
  ];
  if (changes.length > 0 && !dryRun) {
    // Bun and npm write package.json in this shape, and `bun fmt` formats it
    // the same way.
    await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return changes;
};
