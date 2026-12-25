import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTmpDirs, mkTmp, write } from './cli-test-support';
import {
  moveToLockedCli,
  STANDARDS_SCRIPT,
  standardsScriptProblems,
} from './standards-script';

afterEach(cleanupTmpDirs);

const read = (root: string, rel: string): string =>
  readFileSync(join(root, rel), 'utf8');

const GATE =
  'turbo run lint check-types test build test:browser --output-logs=errors-only';

const npmWired = {
  name: 'consumer',
  scripts: {
    standards: 'standards',
    check: `standards check && ${GATE}`,
    'check:fix': `standards  check&&${GATE}`,
    lint: 'biome check .',
  },
  devDependencies: {
    '@biomejs/biome': '2.5.15',
    '@davidvornholt/standards': '0.54.1',
    turbo: '^2.11.7',
  },
};

describe('moveToLockedCli', () => {
  it('points the scripts at standards.sh and drops the npm package', async () => {
    const consumer = mkTmp('locked-cli-');
    write(consumer, 'package.json', JSON.stringify(npmWired));

    const changes = await moveToLockedCli({ consumer, dryRun: false });

    expect(changes).toHaveLength(4);
    const moved = JSON.parse(read(consumer, 'package.json')) as Record<
      string,
      unknown
    >;
    expect(moved).toEqual({
      name: 'consumer',
      scripts: {
        standards: STANDARDS_SCRIPT,
        check: `bun run standards check && ${GATE}`,
        'check:fix': `bun run standards check&&${GATE}`,
        lint: 'biome check .',
      },
      devDependencies: { '@biomejs/biome': '2.5.15', turbo: '^2.11.7' },
    });
    expect(standardsScriptProblems(moved)).toEqual([]);
    expect(await moveToLockedCli({ consumer, dryRun: false })).toEqual([]);
  });

  it('reports without writing in a dry run', async () => {
    const consumer = mkTmp('locked-cli-');
    const before = JSON.stringify(npmWired);
    write(consumer, 'package.json', before);

    expect(await moveToLockedCli({ consumer, dryRun: true })).toHaveLength(4);
    expect(read(consumer, 'package.json')).toBe(before);
  });

  it('leaves a script that only mentions standards check', async () => {
    const consumer = mkTmp('locked-cli-');
    const before = JSON.stringify({
      scripts: {
        standards: STANDARDS_SCRIPT,
        check: 'echo standards check',
        'check:fix': 'standards checks',
      },
    });
    write(consumer, 'package.json', before);

    expect(await moveToLockedCli({ consumer, dryRun: false })).toEqual([]);
    expect(read(consumer, 'package.json')).toBe(before);
  });

  it('adds the standards script that the npm bin stood in for', async () => {
    const consumer = mkTmp('locked-cli-');
    const { standards: _, ...scripts } = npmWired.scripts;
    write(consumer, 'package.json', JSON.stringify({ ...npmWired, scripts }));

    await moveToLockedCli({ consumer, dryRun: false });

    const moved = JSON.parse(read(consumer, 'package.json')) as Record<
      string,
      unknown
    >;
    expect(standardsScriptProblems(moved)).toEqual([]);
  });

  it('never writes through a linked manifest', async () => {
    const outside = mkTmp('locked-cli-outside-');
    const before = JSON.stringify(npmWired);
    write(outside, 'package.json', before);
    const consumer = mkTmp('locked-cli-');
    symlinkSync(join(outside, 'package.json'), join(consumer, 'package.json'));

    expect(await moveToLockedCli({ consumer, dryRun: false })).toEqual([]);
    expect(read(outside, 'package.json')).toBe(before);
  });

  it('leaves an unreadable manifest alone', async () => {
    const consumer = mkTmp('locked-cli-');
    write(consumer, 'package.json', '{ not json');

    expect(await moveToLockedCli({ consumer, dryRun: false })).toEqual([]);
    expect(read(consumer, 'package.json')).toBe('{ not json');
  });
});

describe('standardsScriptProblems', () => {
  it('reports a manifest still wired to the npm package', () => {
    expect(standardsScriptProblems(npmWired)).toEqual([
      `package.json script "standards" must be exactly "${STANDARDS_SCRIPT}"`,
      'package.json script "check" must run bun run standards check',
      'package.json script "check:fix" must run bun run standards check',
    ]);
  });
});
