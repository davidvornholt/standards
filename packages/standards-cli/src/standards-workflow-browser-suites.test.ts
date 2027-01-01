// CI_BROWSER_SUITES gives a browser suite a runner of its own. These tests run
// the two scripts that divide the suites, with a stand-in for Turbo.

import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parse } from 'yaml';
import {
  cleanupTmpDirs,
  mkTmp,
  runProcess,
  type RunResult,
  write,
  yamlRunScript,
} from './cli-test-support';
import { ACTUAL_UPSTREAM } from './repository-test-support';

const WORKFLOW = join(ACTUAL_UPSTREAM, '.github/workflows/standards.yml');
const CHECK_SCRIPT =
  'echo checked && turbo run lint fmt:check check-types test build test:browser --output-logs=errors-only && turbo run test:integration';
const EXECUTABLE_MODE = 0o755;

afterEach(cleanupTmpDirs);

const suite = (name: string, status: 'HIT' | 'MISS') => ({
  taskId: `@example/${name}#test:browser`,
  task: 'test:browser',
  package: `@example/${name}`,
  command: 'playwright test',
  cache: { status },
});

const TASKS = [
  suite('web', 'MISS'),
  suite('admin', 'HIT'),
  suite('app', 'MISS'),
  // Turbo lists a task for every package, also where no script exists.
  { ...suite('ui', 'MISS'), command: '<NONEXISTENT>' },
  { ...suite('web', 'MISS'), taskId: '@example/web#build', task: 'build' },
];

const runStep = (
  stepName: string,
  browserSuites: ReadonlyArray<string>,
  check = CHECK_SCRIPT,
): RunResult & { readonly calls: string; readonly output: string } => {
  const fixture = mkTmp('browser-suites-');
  write(fixture, 'package.json', JSON.stringify({ scripts: { check } }));
  write(fixture, 'bun.lock', '    "turbo": ["turbo@2.11.17", "", {}],\n');
  write(fixture, 'tasks.json', JSON.stringify({ tasks: TASKS }));
  write(fixture, 'calls', '');
  write(fixture, 'output', '');
  for (const command of ['node_modules/.bin/turbo', 'bin/bunx']) {
    write(
      fixture,
      command,
      `#!/usr/bin/env bash\necho "$*" >> calls\ncase "$*" in *--dry=json*) cat tasks.json ;; esac\n`,
    );
    chmodSync(join(fixture, command), EXECUTABLE_MODE);
  }
  const result = runProcess(
    'bash',
    fixture,
    ['-c', yamlRunScript(WORKFLOW, stepName)],
    Object.fromEntries([
      ...Object.entries(process.env),
      ['PATH', `${join(fixture, 'bin')}:${process.env.PATH}`],
      ['BROWSER_SUITES', JSON.stringify(browserSuites)],
      ['PAYLOAD', 'bun'],
      ['RUNNER_TEMP', fixture],
      ['GITHUB_OUTPUT', join(fixture, 'output')],
    ]),
  );
  return {
    ...result,
    calls: readFileSync(join(fixture, 'calls'), 'utf8'),
    output: readFileSync(join(fixture, 'output'), 'utf8'),
  };
};

describe('browser suite plan', () => {
  const PlanStep = 'Pick the suites without a result';

  it('picks the listed suites that have no stored result', () => {
    const { calls, output, status } = runStep(PlanStep, [
      '@example/web',
      '@example/admin',
    ]);
    expect(status).toBe(0);
    expect(output).toBe('missing=["@example/web"]\n');
    expect(calls).toBe(
      'turbo@2.11.17 run @example/web#test:browser @example/admin#test:browser --dry=json -- --workers=100%\n',
    );
  });

  it('fails for a listed package without a browser suite', () => {
    const { output, status } = runStep(PlanStep, ['@example/ui']);
    expect(status).not.toBe(0);
    expect(output).toBe('');
  });

  it('picks nothing from an empty list', () => {
    const { calls, output } = runStep(PlanStep, []);
    expect(output).toBe('missing=[]\n');
    expect(calls).toBe('');
  });

  it("matches the arguments of each suite's own job, which are part of the hash", () => {
    const { jobs } = parse(readFileSync(WORKFLOW, 'utf8')) as {
      readonly jobs: Record<
        string,
        {
          readonly steps: ReadonlyArray<{
            readonly env?: Record<string, string>;
            readonly name?: string;
            readonly run?: string;
          }>;
        }
      >;
    };
    const step = jobs['browser-suite']?.steps.find(
      ({ name }) => name === 'Run the browser suite',
    );
    expect(step?.env?.SUITE).toContain('{{ matrix.suite }}');
    expect(step?.run).toBe(
      'node_modules/.bin/turbo run "$SUITE#test:browser" --output-logs=errors-only -- --workers=100%',
    );
  });
});

describe('quality check beside browser suite jobs', () => {
  it('runs every suite that has no job of its own', () => {
    const { calls, status } = runStep('Check', [
      '@example/web',
      '@example/admin',
    ]);
    expect(status).toBe(0);
    expect(calls.trim().split('\n')).toEqual([
      'run test:browser --dry=json',
      'run lint fmt:check check-types test build @example/app#test:browser --output-logs=errors-only',
      'run test:integration',
    ]);
  });

  it('runs no suite when each has a job', () => {
    const { calls } = runStep('Check', [
      '@example/web',
      '@example/admin',
      '@example/app',
    ]);
    expect(calls).toContain(
      'run lint fmt:check check-types test build --output-logs=errors-only\n',
    );
  });

  it('fails when the check script has no browser suites to divide', () => {
    const { calls, status } = runStep('Check', ['@example/web'], 'true');
    expect(status).not.toBe(0);
    expect(calls).toBe('');
  });
});
