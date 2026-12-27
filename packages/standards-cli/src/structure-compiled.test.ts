import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  buildCallLoadsFiles,
  collectCompiledProgramProblems,
  loadsFilesWhenCompiled,
} from './structure-compiled';
import {
  cleanupStructureTmps,
  newStructureTmp,
  writeInto,
} from './structure-test-support';

afterEach(cleanupStructureTmps);

const FLAGS = '--no-compile-autoload-dotenv --no-compile-autoload-bunfig';

describe('programs compiled with Bun', () => {
  it.each([
    'bun build --compile src/cli.ts --outfile dist/x',
    'bun build src/cli.ts --minify --compile --no-compile-autoload-dotenv',
    `bun build ${FLAGS} --compile a.ts && bun build --compile b.ts`,
  ])('rejects the script %s', (script) => {
    expect(loadsFilesWhenCompiled(script)).toBe(true);
  });

  it.each([
    `bun build --compile ${FLAGS} src/cli.ts --outfile dist/x`,
    'bun build src/index.ts --outdir dist',
    'bun build src/index.ts --compile-later',
  ])('allows the script %s', (script) => {
    expect(loadsFilesWhenCompiled(script)).toBe(false);
  });

  it.each([
    'await Bun.build({ entrypoints, compile: { outfile } });',
    'await Bun.build({ entrypoints, compile: { outfile, autoloadDotenv: false } });',
    'await Bun.build({ compile: { autoloadDotenv: true, autoloadBunfig: false } });',
    'await Bun.build({ compile: { autoloadDotenv: false, autoloadBunfig: false } }); await Bun.build({ compile: true });',
  ])('rejects the call %s', (source) => {
    expect(buildCallLoadsFiles(source)).toBe(true);
  });

  it.each([
    'await Bun.build({ compile: { outfile, autoloadDotenv: false, autoloadBunfig: false } });',
    'await Bun.build({ entrypoints, outdir });',
    'const settings = { compile: true };',
    'await Bun.build({ entrypoints, compile: false });',
  ])('allows the call %s', (source) => {
    expect(buildCallLoadsFiles(source)).toBe(false);
  });

  it('names the script and the file of a workspace', async () => {
    const root = newStructureTmp('structure-compiled-');
    execFileSync('git', ['init', '--quiet', root]);
    const call = 'await Bun.build({ compile: true });\n';
    writeInto(root, 'apps/cli/scripts/build.ts', call);
    writeInto(root, 'apps/cli/scripts/build.test.ts', call);
    writeInto(root, 'elsewhere/build.ts', call);
    execFileSync('git', ['add', '.'], { cwd: root });
    const problems = await collectCompiledProgramProblems(root, [
      {
        rel: 'apps/cli',
        dir: `${root}/apps/cli`,
        manifest: { scripts: { build: 'bun build --compile src/cli.ts' } },
      },
    ]);
    expect(problems.map((problem) => problem.split(' ')[0])).toEqual([
      'apps/cli/package.json:',
      'apps/cli/scripts/build.ts:',
    ]);
  });
});
