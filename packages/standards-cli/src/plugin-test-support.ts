import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { BUNFIG_FILE, BUNFIG_SPLIT } from './bunfig';
import { splitAt } from './split-file';

const REPO_ROOT = join(import.meta.dir, '../../..');
const RULES = 'lint-rules';
const CASE_INDEX = /\/(?<index>\d+)\/tree\//u;

export type Case = string | readonly [file: string, source: string];

type FileResult = {
  readonly filePath: string;
  readonly messages: ReadonlyArray<{ readonly ruleId: string | null }>;
};

// Lints every case in a folder of its own with the shared settings, in one run,
// and returns the cases that `rule` reports. A rule of the plugin is turned on,
// because some of them are off until a repository wants them.
export const reportedBy = (
  rule: string,
  defaultFile: string,
  cases: ReadonlyArray<Case>,
): ReadonlyArray<Case> => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-rule-'));
  try {
    const write = (path: string, text: string): void => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    const shared = splitAt(
      BUNFIG_SPLIT,
      readFileSync(join(REPO_ROOT, BUNFIG_FILE), 'utf8'),
    );
    write(
      BUNFIG_FILE,
      `${shared?.head}${rule.startsWith('standards/') ? `[[lint.overrides]]\nfiles = ["**"]\nrules = { "${rule}" = "error" }\n` : ''}`,
    );
    cpSync(join(REPO_ROOT, RULES), join(dir, RULES), { recursive: true });
    for (const [index, item] of cases.entries()) {
      const [file, source] =
        typeof item === 'string' ? [defaultFile, item] : item;
      write(`${index}/tree/${file}`, `${source}\n`);
    }
    const { stdout, stderr } = spawnSync(
      process.execPath,
      ['lint', '--no-script', '-f', 'json', '.'],
      { cwd: dir, encoding: 'utf8' },
    );
    if (!stdout.startsWith('[')) {
      throw new Error(`bun lint failed: ${stderr}`);
    }
    const reported = new Set(
      (JSON.parse(stdout) as ReadonlyArray<FileResult>)
        .filter(({ messages }) =>
          messages.some(({ ruleId }) => ruleId === rule),
        )
        .map(({ filePath }) =>
          Number(CASE_INDEX.exec(filePath)?.groups?.index),
        ),
    );
    return cases.filter((_, index) => reported.has(index));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
