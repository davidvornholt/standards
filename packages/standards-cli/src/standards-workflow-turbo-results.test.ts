import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parse } from 'yaml';
import {
  ACTUAL_UPSTREAM,
  cleanupTmpDirs,
  mkTmp,
  runProcess,
  write,
  yamlRunScript,
} from './cli-test-support';

const WORKFLOW = join(ACTUAL_UPSTREAM, '.github/workflows/standards.yml');
const COLLECT_STEP = 'Collect the new Turbo results';
const MERGE_STEP = 'Merge the Turbo results';

type Step = {
  readonly if?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
};
const stepsOf = (job: string): ReadonlyArray<Step> => {
  const { jobs } = parse(readFileSync(WORKFLOW, 'utf8')) as {
    jobs: Record<string, { steps: ReadonlyArray<Step> }>;
  };
  return jobs[job]?.steps ?? [];
};

const list = (dir: string): ReadonlyArray<string> =>
  existsSync(dir) ? readdirSync(dir).sort() : [];

const runStep = (step: string, files: Readonly<Record<string, string>>) => {
  const dir = mkTmp('standards-turbo-results-');
  for (const [name, content] of Object.entries(files)) {
    write(dir, name, content);
  }
  const output = join(dir, 'output');
  write(dir, 'output', '');
  const { status } = runProcess(
    'bash',
    dir,
    ['-euo', 'pipefail', '-c', yamlRunScript(WORKFLOW, step)],
    { ...process.env, ...Object.fromEntries([['GITHUB_OUTPUT', output]]) },
  );
  return {
    cache: list(join(dir, '.turbo/cache')),
    output: readFileSync(output, 'utf8'),
    results: list(join(dir, 'turbo-results')),
    status,
    used: existsSync(join(dir, 'turbo-results/used'))
      ? readFileSync(join(dir, 'turbo-results/used'), 'utf8')
      : '',
  };
};

const summary = (
  tasks: Readonly<Record<string, string>>,
  { cache = true, command = 'bun test' } = {},
): string =>
  JSON.stringify({
    tasks: Object.entries(tasks).map(([hash, status]) => ({
      hash,
      cache: { status },
      command,
      resolvedTaskDefinition: { cache },
    })),
  });

afterEach(cleanupTmpDirs);

describe('collecting the Turbo results of a pull request', () => {
  it('keeps new results and names every result the tree needs', () => {
    const { results, status, used } = runStep(COLLECT_STEP, {
      '.turbo/cache/aa.tar.zst': '',
      '.turbo/cache/aa-meta.json': '',
      '.turbo/cache/bb.tar.zst': '',
      '.turbo/cache/dd.tar.zst': '',
      // Turbo could not write the result of cc.
      '.turbo/runs/1.json': summary({ aa: 'MISS', bb: 'HIT', cc: 'MISS' }),
      '.turbo/runs/2.json': summary({ aa: 'HIT' }),
      '.turbo/runs/3.json': summary({ ee: 'MISS' }, { cache: false }),
      '.turbo/runs/4.json': summary(
        { ff: 'MISS' },
        { command: '<NONEXISTENT>' },
      ),
    });
    expect(status).toBe(0);
    expect(results).toEqual(['aa-meta.json', 'aa.tar.zst', 'used']);
    expect(new Set(used.trim().split('\n'))).toEqual(
      new Set(['aa', 'bb', 'cc']),
    );
  });

  it('collects nothing without a Turbo run', () => {
    expect(runStep(COLLECT_STEP, {})).toMatchObject({ results: [], status: 0 });
  });
});

describe('merging the Turbo results into the snapshot of main', () => {
  it('adds the new results and drops those the tree no longer needs', () => {
    expect(
      runStep(MERGE_STEP, {
        '.turbo/cache/bb-meta.json': '',
        '.turbo/cache/bb.tar.zst': '',
        '.turbo/cache/dd-meta.json': '',
        'turbo-results/aa-meta.json': '',
        'turbo-results/aa.tar.zst': '',
        'turbo-results/used': 'aa\nbb\n',
      }),
    ).toMatchObject({
      cache: ['aa-meta.json', 'aa.tar.zst', 'bb-meta.json', 'bb.tar.zst'],
      output: 'complete=true\n',
      status: 0,
    });
  });

  it.each(['aa.tar.zst', 'aa-meta.json'])(
    'publishes nothing when a result has only %s',
    (file) => {
      expect(
        runStep(MERGE_STEP, {
          [`turbo-results/${file}`]: '',
          'turbo-results/used': 'aa\n',
        }),
      ).toMatchObject({ output: '', status: 0 });
    },
  );
});

describe('wiring of the Turbo results', () => {
  it('writes the snapshot that the quality job restores', () => {
    const snapshot = (job: string, action: string) => {
      const step = stepsOf(job).find(
        ({ uses, with: input }) =>
          uses?.startsWith(action) && input?.path === '.turbo/cache',
      );
      return step?.with;
    };
    const restored = snapshot('quality', 'actions/cache/restore@');
    expect(restored?.key).toBeString();
    expect(snapshot('reuse', 'actions/cache/restore@')).toEqual(restored);
    expect(snapshot('reuse', 'actions/cache/save@')?.key).toBe(restored?.key);
  });

  it('takes no results from a fork', () => {
    expect(
      stepsOf('quality').find(({ name }) => name === COLLECT_STEP)?.if,
    ).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository',
    );
  });
});
