import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { collectRuntimeImageProblems } from './structure-runtime-image';
import {
  cleanupStructureTmps,
  newStructureTmp,
  writeInto,
} from './structure-test-support';

afterEach(cleanupStructureTmps);

const DOCKERFILE = `FROM oven/bun AS builder
COPY . .

FROM oven/bun AS runner
COPY --from=builder /app/apps/web/package.json ./apps/web/package.json
COPY --from=builder /app/apps/web/scripts/serve.ts ./apps/web/scripts/serve.ts
`;
const MISSING_FILE = /copy |, which/u;
const copy = (path: string): string =>
  `COPY --from=builder /app/${path} ./${path}\n`;

const missing = async (
  dockerfile: string,
  scripts: Record<string, string> = { start: 'bun run scripts/serve.ts' },
) => {
  const root = newStructureTmp('structure-runtime-image-');
  execFileSync('git', ['init', '--quiet', root]);
  const files = {
    // biome-ignore lint/style/useNamingConvention: Docker's name for the file.
    Dockerfile: dockerfile,
    'apps/web/scripts/serve.ts': `import { readFile } from 'node:fs/promises';
import '../src/headers';
import settings from '../src/settings.json';
import type { Server } from '../src/server';
import 'not-installed';
export const server: Server | undefined = undefined;
void [readFile, settings];
`,
    'apps/web/scripts/seed.ts': "import '../src/seed-data';\n",
    'apps/web/src/settings.json': '{"port":3000}\n',
    'apps/web/src/headers.ts':
      "import './values';\nexport const same = <T>(value: T) => value;\n",
    'apps/web/src/values.ts': "import './headers';\n",
    'apps/web/src/server.ts': 'export type Server = string;\n',
    'apps/web/src/seed-data.ts': '',
  };
  for (const [name, content] of Object.entries(files)) {
    writeInto(root, name, content);
  }
  execFileSync('git', ['add', '.'], { cwd: root });
  const problems = await collectRuntimeImageProblems(root, [
    { rel: 'apps/web', dir: `${root}/apps/web`, manifest: { scripts } },
  ]);
  return problems.map((problem) => problem.split(MISSING_FILE)[1]);
};

describe('files the last image stage needs', () => {
  it('names every file the server imports that the stage does not copy', async () => {
    expect(await missing(DOCKERFILE)).toEqual([
      'apps/web/src/headers.ts',
      'apps/web/src/settings.json',
      'apps/web/src/values.ts',
    ]);
  });

  it.each([
    copy('apps/web/src'),
    copy('apps/web/src/headers.ts') +
      copy('apps/web/src/settings.json') +
      copy('apps/web/src/values.ts'),
    'COPY . .\n',
    'COPY apps/web/src/*.ts apps/web/src/*.json ./apps/web/src/\n',
    'COPY --from=builder /app ./\n',
    `COPY ["apps/web/src", "./apps/web/src"]\n`,
    `${copy('apps/web/src')}FROM runner AS release\n`,
    'COPY --from=builder /app/apps/web/src/headers.ts /app/apps/web/src/settings.json /app/apps/web/src/values.ts ./apps/web/src/\n',
  ])('accepts %s', async (copies) => {
    expect(await missing(DOCKERFILE + copies)).toEqual([]);
  });

  it('names a migration script that the stage does not copy', async () => {
    expect(
      await missing(
        DOCKERFILE +
          copy('apps/web/src/headers.ts') +
          copy('apps/web/src/settings.json') +
          copy('apps/web/src/values.ts'),
        {
          start: 'bun run scripts/serve.ts',
          'db:migrate:deploy': 'bun run scripts/seed.ts',
          'db:seed': 'bun run scripts/other.ts',
        },
      ),
    ).toEqual(['apps/web/scripts/seed.ts', 'apps/web/src/seed-data.ts']);
  });

  it('reads the app also when the stage copies all of it', async () => {
    const root = newStructureTmp('structure-runtime-image-');
    execFileSync('git', ['init', '--quiet', root]);
    writeInto(root, 'Dockerfile', `FROM oven/bun\n${copy('apps/web')}`);
    writeInto(root, 'apps/web/serve.ts', "import '../../packages/db/pool';\n");
    writeInto(root, 'packages/db/pool.ts', '');
    execFileSync('git', ['add', '.'], { cwd: root });
    const manifest = { scripts: { start: 'bun serve.ts' } };
    const problems = await collectRuntimeImageProblems(root, [
      { rel: 'apps/web', dir: `${root}/apps/web`, manifest },
    ]);
    expect(problems).toEqual([expect.stringContaining('packages/db/pool.ts')]);
  });

  it('ignores an image without the app, such as one for migrations', async () => {
    expect(await missing('FROM oven/bun\nCOPY packages/db ./\n')).toEqual([]);
  });
});
