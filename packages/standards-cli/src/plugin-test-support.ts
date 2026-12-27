import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '../../..');
const BIOME = join(REPO_ROOT, 'node_modules/.bin/biome');
const REPORTED_FILE = /file=[^,]*?(?<index>\d+)\/tree\//gu;

export type Case = string | readonly [file: string, source: string];

// Lints every case in a folder of its own with only the named plugin, in one
// run of Biome, and returns the cases that the plugin reports.
export const reportedBy = (
  plugin: string,
  defaultFile: string,
  cases: ReadonlyArray<Case>,
): ReadonlyArray<Case> => {
  const dir = mkdtempSync(join(tmpdir(), 'biome-plugin-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '--quiet']);
    const write = (path: string, text: string): void => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    write(
      'biome.json',
      JSON.stringify({
        plugins: [join(REPO_ROOT, 'biome-plugins', `${plugin}.grit`)],
        linter: { rules: { preset: 'none' } },
      }),
    );
    for (const [index, item] of cases.entries()) {
      const [file, source] =
        typeof item === 'string' ? [defaultFile, item] : item;
      write(`${index}/tree/${file}`, `${source}\n`);
    }
    const { stdout } = spawnSync(
      BIOME,
      ['lint', '--reporter=github', '--max-diagnostics=none', '.'],
      { cwd: dir, encoding: 'utf8' },
    );
    const reported = new Set(
      [...stdout.matchAll(REPORTED_FILE)].map(({ groups }) =>
        Number(groups?.index),
      ),
    );
    return cases.filter((_, index) => reported.has(index));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
