import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import {
  cleanupTmpDirs,
  mkTmp,
  type RunResult,
  runProcess,
  write,
  writeSyncManifest,
} from './cli-test-support';
import {
  collectContainerWorkspaceProblems,
  editContainerFile,
} from './container-workspaces';
import type { Workspace } from './structure-workspace';

afterEach(cleanupTmpDirs);

const ENGINE = join(import.meta.dir, 'cli.ts');

const workspace = (
  rel: string,
  dependencies: ReadonlyArray<string> = [],
): Workspace => ({
  rel,
  dir: rel,
  manifest: {
    name: `@x/${rel.split('/').at(-1)}`,
    devDependencies: Object.fromEntries(
      dependencies.map((name) => [`@x/${name}`, 'workspace:*']),
    ),
  },
});

// apps/web and packages/a depend on the synced packages/b; apps/cli on nothing.
const WORKSPACES = [
  workspace('apps/web', ['a', 'b', 'db']),
  workspace('apps/cli'),
  workspace('packages/a', ['b']),
  workspace('packages/b'),
  workspace('packages/db'),
];
const SYNCED = { workspaces: WORKSPACES, synced: ['packages/a', 'packages/b'] };

const DOCKERFILE = `FROM oven/bun AS deps
COPY package.json bun.lock ./
COPY apps/web/package.json ./apps/web/package.json
COPY packages/a/package.json ./packages/a/package.json
COPY packages/db/package.json ./packages/db/package.json
# Install every workspace.
RUN bun install --frozen-lockfile \\
  --production

FROM oven/bun AS cli
COPY package.json bun.lock ./
COPY apps/cli/package.json apps/cli/package.json
RUN bun install --frozen-lockfile

FROM oven/bun AS runner
COPY --from=deps /app/packages/a/package.json ./packages/a/package.json
COPY packages/a/package.json ./packages/a/package.json
CMD ["bun", "start"]
`;

describe('editContainerFile', () => {
  it('adds the copy once to a parent stage that installing stages start from', () => {
    const text =
      'FROM oven/bun AS manifests\nCOPY apps/web/package.json apps/web/package.json\nCOPY packages/a/package.json packages/a/package.json\n\nFROM manifests AS deps\nRUN bun install\n\nFROM MANIFESTS AS prod\nRUN bun install --production\n';
    const edit = editContainerFile(text, { ...SYNCED, removed: [] });

    expect(edit.text).toBe(
      text.replace(
        'packages/a/package.json\n',
        'packages/a/package.json\nCOPY packages/b/package.json packages/b/package.json\n',
      ),
    );
    expect(editContainerFile(edit.text, { ...SYNCED, removed: [] }).text).toBe(
      edit.text,
    );
  });

  it('gives a child stage the copies its parent makes after installing', () => {
    const text =
      'FROM oven/bun AS manifests\nRUN bun install\nCOPY packages/a/package.json packages/a/package.json\n\nFROM --platform=linux/amd64 manifests AS deps\nRUN bun install\n';

    expect(editContainerFile(text, { ...SYNCED, removed: [] }).text).toBe(
      text.replace(
        'packages/a/package.json\n',
        'packages/a/package.json\nCOPY packages/b/package.json packages/b/package.json\n',
      ),
    );
  });

  it('adds every missing package once after a multiline neighbor', () => {
    const packages = {
      workspaces: [
        workspace('packages/a', ['b', 'c']),
        workspace('packages/b'),
        workspace('packages/c'),
      ],
      synced: ['packages/a', 'packages/b', 'packages/c'],
      removed: [],
    };
    const text =
      'FROM oven/bun\nCOPY \\\n  packages/a/package.json packages/a/\nRUN bun install\n';
    const edit = editContainerFile(text, packages);

    expect(edit.text).toBe(
      'FROM oven/bun\nCOPY \\\n  packages/a/package.json packages/a/\nCOPY \\\n  packages/b/package.json packages/b/\nCOPY \\\n  packages/c/package.json packages/c/\nRUN bun install\n',
    );
    expect(editContainerFile(edit.text, packages).text).toBe(edit.text);
  });

  it('adds the copy before the install even when the stage copies everything later', () => {
    const text =
      'FROM oven/bun\nCOPY packages/a/package.json packages/a/package.json\nRUN bun install\nCOPY . .\n';

    expect(editContainerFile(text, { ...SYNCED, removed: [] }).text).toBe(
      'FROM oven/bun\nCOPY packages/a/package.json packages/a/package.json\nCOPY packages/b/package.json packages/b/package.json\nRUN bun install\nCOPY . .\n',
    );
  });

  it('copies a missing synced package next to its neighbor in each stage that needs it', () => {
    const edit = editContainerFile(DOCKERFILE, { ...SYNCED, removed: [] });

    expect(edit.added).toEqual(['packages/b']);
    expect(edit.text).toBe(
      DOCKERFILE.replace(
        'COPY packages/a/package.json ./packages/a/package.json\nCOPY packages/db',
        'COPY packages/a/package.json ./packages/a/package.json\nCOPY packages/b/package.json ./packages/b/package.json\nCOPY packages/db',
      ),
    );
  });

  it('places a package that sorts first before its neighbor', () => {
    const text = DOCKERFILE.replaceAll('packages/a/', 'packages/c/');
    const edit = editContainerFile(text, {
      workspaces: [
        workspace('apps/web', ['b', 'c', 'db']),
        workspace('packages/b'),
        workspace('packages/c'),
        workspace('packages/db'),
      ],
      synced: ['packages/b', 'packages/c'],
      removed: [],
    });

    expect(edit.text).toContain(
      'COPY packages/b/package.json ./packages/b/package.json\nCOPY packages/c/package.json',
    );
  });

  it('removes the COPY of a removed package from every stage', () => {
    const edit = editContainerFile(DOCKERFILE, {
      workspaces: WORKSPACES.filter(({ rel }) => rel !== 'packages/a'),
      synced: ['packages/b'],
      removed: ['packages/a'],
    });

    expect(edit.removed).toEqual(['packages/a', 'packages/a']);
    expect(edit.text).not.toContain('COPY packages/a/');
    expect(edit.text).toContain('COPY --from=deps /app/packages/a/');
  });

  it('leaves a stage that already copies the package another way', () => {
    const text = DOCKERFILE.replace(
      'COPY packages/db/package.json',
      'COPY packages/*/package.json',
    );

    expect(editContainerFile(text, { ...SYNCED, removed: [] }).text).toBe(text);
  });
});

const gitRepository = (
  files: ReadonlyArray<readonly [string, string]>,
): string => {
  const dir = mkTmp('container-workspaces-');
  execFileSync('git', ['init', '--quiet', dir]);
  for (const [path, content] of files) {
    write(dir, path, content);
  }
  execFileSync('git', ['add', '--all'], { cwd: dir });
  return dir;
};

const MANIFESTS = ['apps/web', 'apps/cli', 'packages/a', 'packages/db'].map(
  (rel) => [`${rel}/package.json`, '{}\n'] as const,
);

describe('collectContainerWorkspaceProblems', () => {
  it('reports a needed workspace a stage misses and a manifest that does not exist', async () => {
    const dir = gitRepository([...MANIFESTS, ['Containerfile', DOCKERFILE]]);

    expect(await collectContainerWorkspaceProblems(dir, WORKSPACES)).toEqual([
      "Containerfile: the stage on line 1 runs bun install but doesn't copy packages/b/package.json, which a copied workspace depends on, so the install fails; copy it like the other workspace manifests, as `standards sync` does for synced packages",
    ]);

    const removed = gitRepository([
      ...MANIFESTS,
      ['Containerfile', DOCKERFILE.replace('packages/a/', 'packages/gone/')],
    ]);
    const problems = await collectContainerWorkspaceProblems(
      removed,
      WORKSPACES,
    );
    expect(problems).toContain(
      "Containerfile: the stage on line 1 copies packages/gone/package.json, which doesn't exist, so the image build fails; remove that COPY",
    );
  });

  it('skips sources it cannot resolve and those of a nested build context', async () => {
    const dir = gitRepository([
      ...MANIFESTS,
      ['tools/site/package.json', '{}\n'],
      [
        'tools/Dockerfile',
        'FROM oven/bun\nARG PKG=packages/a\nCOPY $PKG/package.json ./\nADD https://example.org/x/package.json ./\nCOPY site/package.json ./\n',
      ],
    ]);

    expect(await collectContainerWorkspaceProblems(dir, WORKSPACES)).toEqual(
      [],
    );
  });

  it('accepts a stage that copies the whole build context', async () => {
    const dir = gitRepository([
      ...MANIFESTS,
      ['Dockerfile', 'FROM oven/bun\nCOPY . .\nRUN bun install\n'],
    ]);

    expect(await collectContainerWorkspaceProblems(dir, WORKSPACES)).toEqual(
      [],
    );
  });
});

const run = (cwd: string, args: ReadonlyArray<string>): RunResult =>
  runProcess('bun', cwd, [ENGINE, ...args], process.env);

describe('sync', () => {
  it("keeps the consumer's container files copying the synced packages", () => {
    const up = mkTmp('container-sync-up-');
    write(up, 'template/package.json', '{}\n');
    write(up, 'packages/a/package.json', '{ "name": "@x/a" }\n');
    write(up, 'packages/old/package.json', '{ "name": "@x/old" }\n');
    writeSyncManifest(up, up, ['packages/a', 'packages/old']);
    const dir = gitRepository([
      ['package.json', '{ "workspaces": ["apps/*", "packages/*"] }\n'],
      [
        'apps/web/package.json',
        '{ "dependencies": { "@x/a": "workspace:*" } }\n',
      ],
      [
        'Dockerfile',
        'FROM oven/bun\nCOPY package.json bun.lock ./\nCOPY apps/web/package.json apps/web/\nCOPY packages/a/package.json packages/a/\nCOPY packages/old/package.json packages/old/\nRUN bun install --frozen-lockfile\n',
      ],
    ]);
    expect(run(dir, ['sync', '--from', up, '--dir', dir]).status).toBe(0);

    // The next sync removes packages/old and adds packages/b, which a needs.
    write(
      up,
      'packages/a/package.json',
      '{ "name": "@x/a", "dependencies": { "@x/b": "workspace:*" } }\n',
    );
    write(up, 'packages/b/package.json', '{ "name": "@x/b" }\n');
    writeSyncManifest(up, up, ['packages/a', 'packages/b']);
    const result = run(dir, ['sync', '--from', up, '--dir', dir]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'copied packages/b/package.json before bun install in Dockerfile',
    );
    expect(result.stdout).toContain(
      'removed the COPY of packages/old/package.json from Dockerfile',
    );
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(
      'FROM oven/bun\nCOPY package.json bun.lock ./\nCOPY apps/web/package.json apps/web/\nCOPY packages/a/package.json packages/a/\nCOPY packages/b/package.json packages/b/\nRUN bun install --frozen-lockfile\n',
    );
  });
});
