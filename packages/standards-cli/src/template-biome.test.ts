// Fixture tests for the seeded Biome wrapper: a consumer initialized from the
// template must survive a Claude agent worktree appearing under
// .claude/worktrees — a full checkout whose own root biome.jsonc Biome would
// otherwise reject as a nested root configuration.

import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '../../..');
const BIOME = join(REPO_ROOT, 'node_modules/.bin/biome');
const BASE = readFileSync(join(REPO_ROOT, 'biome.base.jsonc'), 'utf8');
const PLUGIN_PATH = 'biome-plugins/no-sibling-feature-imports.grit';
const PLUGIN = readFileSync(join(REPO_ROOT, PLUGIN_PATH), 'utf8');
const WRAPPER = readFileSync(join(REPO_ROOT, 'template/biome.jsonc'), 'utf8');
const WORKTREE_ENTRY = /, "!{1,2}\.claude\/worktrees"/u;

type RunResult = { output: string; status: number };

const tmps: Array<string> = [];
afterEach(() => {
  for (const dir of tmps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const write = (root: string, rel: string, content: string): void => {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
};

// A consumer checkout with a complete parallel checkout in a Claude worktree:
// the nested wrapper's extends target resolves, so the only possible failure
// is the nested-root discovery itself.
const buildFixture = (wrapper: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'template-biome-'));
  tmps.push(dir);
  execFileSync('git', ['-C', dir, 'init', '--quiet']);
  write(dir, 'biome.base.jsonc', BASE);
  write(dir, PLUGIN_PATH, PLUGIN);
  write(dir, 'biome.jsonc', wrapper);
  write(dir, 'src/answer.ts', 'export const answer = 42;\n');
  write(dir, '.claude/worktrees/task/biome.base.jsonc', BASE);
  write(dir, `.claude/worktrees/task/${PLUGIN_PATH}`, PLUGIN);
  write(dir, '.claude/worktrees/task/biome.jsonc', WRAPPER);
  write(dir, '.claude/worktrees/task/src/wip.ts', 'export const wip = 1;\n');
  return dir;
};

const check = (dir: string): RunResult => {
  try {
    const stdout = execFileSync(BIOME, ['check', '.'], {
      cwd: dir,
      encoding: 'utf8',
    });
    return { output: stdout, status: 0 };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return {
      output: `${e.stdout ?? ''}${e.stderr ?? ''}`,
      status: e.status ?? 1,
    };
  }
};

describe('template biome wrapper', () => {
  it('keeps a worktree biome.jsonc undiscovered as a nested root', () => {
    const result = check(buildFixture(WRAPPER));
    expect(result.output).not.toContain('nested root configuration');
    expect(result.status).toBe(0);
  });

  it('keeps ordinary worktree exclusion compatible with the pinned Biome version', () => {
    const ordinaryExclude = WRAPPER.replace(
      WORKTREE_ENTRY,
      ', "!.claude/worktrees"',
    );
    const result = check(buildFixture(ordinaryExclude));
    expect(result.output).not.toContain('nested root configuration');
    expect(result.status).toBe(0);
  });

  it('fails on the nested root without the worktree ignore, proving the entry is load-bearing', () => {
    const stripped = WRAPPER.replace(WORKTREE_ENTRY, '');
    const result = check(buildFixture(stripped));
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('nested root configuration');
  });
});

describe('Bun runtime boundaries', () => {
  it('allows Bun imports in tests while rejecting them in application code', () => {
    const dir = buildFixture(WRAPPER);
    const source =
      "import { expect, it } from 'bun:test';\nit('works', () => { expect(true).toBe(true); });\n";
    write(dir, 'src/runtime.test.ts', source);
    expect(check(dir).output).not.toContain('lint/nursery/noBunModules');
    write(dir, 'src/runtime.ts', source);
    const result = check(dir);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('lint/nursery/noBunModules');
  });
});

describe('sibling feature imports', () => {
  const Message = "A feature can't import another feature";
  const importFrom = (file: string, statement: string): string => {
    const dir = buildFixture(WRAPPER);
    write(dir, file, `${statement}\n`);
    return check(dir).output;
  };

  it.each([
    ['apps/web/src/features/a/x.ts', "export { b } from '../b/y';"],
    ['apps/web/src/features/a/one/x.ts', "export { b } from '../../b/y';"],
    [
      'apps/web/src/features/a/1/2/3/4/5/6/x.tsx',
      "export { b } from '../../../../../../../b/y';",
    ],
    ['apps/web/src/features/a/x.ts', "export { b } from '@/features/b/y';"],
    ['apps/web/src/features/a/x.ts', "export { b } from '#/features/b';"],
    ['apps/web/src/features/a/x.ts', "import type { B } from '../b/y';"],
    ['apps/web/src/features/a/x.ts', "export const b = import('../b/y');"],
  ])('rejects %s: %s', (file, statement) => {
    expect(importFrom(file, statement)).toContain(Message);
  });

  it.each([
    ['apps/web/src/features/a/x.ts', "export { b } from './b/y';"],
    ['apps/web/src/features/a/one/x.ts', "export { b } from '../b/y';"],
    ['apps/web/src/features/a/one/x.ts', "export { b } from '../../a/y';"],
    ['apps/web/src/features/a/x.ts', "export { b } from '@/features/a/y';"],
    ['apps/web/src/features/a/x.ts', "export { b } from '../../shared/y';"],
    ['apps/web/src/features/a/x.ts', "export { b } from '@app/features/b';"],
    ['apps/web/src/app/x.ts', "export { b } from '../features/b/y';"],
  ])('allows %s: %s', (file, statement) => {
    expect(importFrom(file, statement)).not.toContain(Message);
  });
});
