// Fixture tests for the seeded Biome wrapper: a consumer initialized from the
// template must survive a Claude agent worktree appearing under
// .claude/worktrees — a full checkout whose own root biome.jsonc Biome would
// otherwise reject as a nested root configuration.

import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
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

const REPO_ROOT = join(import.meta.dir, '../../..');
const BIOME = join(REPO_ROOT, 'node_modules/.bin/biome');
const BASE = readFileSync(join(REPO_ROOT, 'biome.base.jsonc'), 'utf8');
const PLUGINS = 'biome-plugins';
const WRAPPER = readFileSync(join(REPO_ROOT, 'template/biome.jsonc'), 'utf8');
const SCHEMA_VERSION = /biomejs\.dev\/schemas\/(?<version>[^/]+)\//u;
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
  cpSync(join(REPO_ROOT, PLUGINS), join(dir, PLUGINS), { recursive: true });
  write(dir, 'biome.jsonc', wrapper);
  write(dir, 'src/answer.ts', 'export const answer = 42;\n');
  write(dir, '.claude/worktrees/task/biome.base.jsonc', BASE);
  cpSync(
    join(REPO_ROOT, PLUGINS),
    join(dir, '.claude/worktrees/task', PLUGINS),
    {
      recursive: true,
    },
  );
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

const checkFile = (file: string, statement: string): string => {
  const dir = buildFixture(WRAPPER);
  write(dir, file, `${statement}\n`);
  return check(dir).output;
};

describe('Biome version pins', () => {
  // A `$schema` of another version only draws a notice from Biome, so the gate
  // would pass with an upgrade applied to some of these files.
  it('names one version in every pin and schema URL', () => {
    const pins = ['package.json', 'template/package.json'].map((path) => {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, path), 'utf8'),
      ) as { devDependencies: Record<string, string> };
      return [path, manifest.devDependencies['@biomejs/biome']];
    });
    const schemas = [
      'biome.jsonc',
      'biome.base.jsonc',
      'template/biome.jsonc',
    ].map((path) => [
      path,
      readFileSync(join(REPO_ROOT, path), 'utf8').match(SCHEMA_VERSION)?.groups
        ?.version,
    ]);
    const version = pins[0]?.[1];
    expect(version).toBeDefined();
    expect([...pins, ...schemas].filter(([, pin]) => pin !== version)).toEqual(
      [],
    );
  });
});

describe('sibling feature imports', () => {
  const Message = "A feature can't import another feature";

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
    expect(checkFile(file, statement)).toContain(Message);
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
    expect(checkFile(file, statement)).not.toContain(Message);
  });
});

describe('Tailwind palette classes', () => {
  const Message = "Tailwind's default palette bypasses the app's theme";

  it.each([
    'export const A = () => <p className="p-2 text-blue-400">a</p>;',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture's own template literal.
    'export const a = (b: string) => `hover:bg-red-50/50 ${b}`;',
    "export const a = ['p-2', 'dark:!border-x-zinc-950'];",
  ])('rejects %s', (statement) => {
    expect(checkFile('src/a.tsx', statement)).toContain(Message);
  });

  it.each([
    "export const a = 'bg-surface text-primary-400 size-400';",
    "export const a = 'my-text-blue-400 text-blue-4000 text-blue-ish';",
  ])('allows %s', (statement) => {
    expect(checkFile('src/a.tsx', statement)).not.toContain(Message);
  });
});

describe('accessibility scans without an assertion', () => {
  const Message = "This scan's result is unused";

  it.each([
    'await scanWcag22AaViolations(page);',
    'scanWcag22AaViolations(page);',
  ])('rejects %s', (statement) => {
    expect(checkFile('src/a.ts', statement)).toContain(Message);
  });

  it.each([
    'expect(await scanWcag22AaViolations(page)).toEqual([]);',
    'export const violations = await scanWcag22AaViolations(page);',
    'export const scan = () => scanWcag22AaViolations(page);',
  ])('allows %s', (statement) => {
    expect(checkFile('src/a.ts', statement)).not.toContain(Message);
  });
});

describe('requests that cancelling cannot stop', () => {
  const Message = 'goes on after the work is cancelled';

  it.each([
    'export const a = generateText({ model, prompt });',
    'export const a = Effect.tryPromise(() => fetch(url));',
    'export const a = Effect.tryPromise({ try: () => fetch(url), catch: String });',
    'export const a = Effect.tryPromise(async (signal) => { await fetch(b, { signal }); return fetch(c); });',
    'export const a = generateText({ model: provider({ abortSignal }) });',
    'export const a = Effect.tryPromise((signal) => fetch(url, { body: encode(signal) }));',
    'export const a = generateText({ ...options, model });',
    'export const a = Effect.tryPromise(() => fetch(url, { ...options, method }));',
    'export const a = Effect.tryPromise<Response, Error>({ try: () => fetch(url), catch: asError });',
  ])('rejects %s', (statement) => {
    expect(checkFile('src/a.ts', statement)).toContain(Message);
  });

  it.each([
    'export const a = streamText({ model, prompt, abortSignal: signal });',
    'export const a = streamText({ model, abortSignal });',
    'export const a = generateText({ ...options, abortSignal });',
    'export const a = generateText(options);',
    'export const a = Effect.tryPromise((signal) => { const options = { signal }; return fetch(url, options); });',
    'export const a = Effect.tryPromise((signal) => fetch(new Request(url, { signal })));',
    'export const a = Effect.tryPromise((signal) => fetch(url, { signal }));',
    'export const a = Effect.tryPromise(() => load(url));',
  ])('allows %s', (statement) => {
    expect(checkFile('src/a.ts', statement)).not.toContain(Message);
  });

  it('leaves tests alone', () => {
    expect(
      checkFile('src/a.test.ts', 'export const a = generateText({ model });'),
    ).not.toContain(Message);
  });
});
