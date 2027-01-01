// The quality job's Check step writes one Turbo run summary per `turbo run`.
// These tests run the workflow script that turns them into the task table
// against fixture summaries.

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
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
const SUMMARY_STEP = 'Summarize Turbo tasks';
const BUILD_START_MS = 1000;
const BUILD_END_MS = 3500;
const HIT_END_MS = 40;
const INTEGRATION_END_MS = 12_000;

type QualityStep = { readonly name?: string; readonly if?: string };
type TaskStatus = 'HIT' | 'MISS';

afterEach(cleanupTmpDirs);

const qualitySteps = (): ReadonlyArray<QualityStep> =>
  (
    parse(readFileSync(WORKFLOW, 'utf8')) as {
      readonly jobs: {
        readonly quality: { readonly steps: Array<QualityStep> };
      };
    }
  ).jobs.quality.steps;

const task = (
  taskId: string,
  hash: string,
  status: TaskStatus,
  [startTime, endTime]: readonly [number, number],
) => ({
  taskId,
  hash,
  cache: { status },
  execution: { startTime, endTime, exitCode: 0 },
});

const writeSummary = (
  fixture: string,
  name: string,
  tasks: ReadonlyArray<ReturnType<typeof task>>,
): void =>
  write(fixture, `.turbo/runs/${name}.json`, JSON.stringify({ tasks }));

const runStep = (
  stepName: string,
  fixture: string,
  env: ReadonlyArray<readonly [string, string]> = [],
): RunResult =>
  runProcess('bash', fixture, ['-c', yamlRunScript(WORKFLOW, stepName)], {
    ...process.env,
    ...Object.fromEntries(env),
  });

describe('Turbo task table', () => {
  it('runs after the check, also when it failed', () => {
    const steps = qualitySteps();
    const summaryIndex = steps.findIndex((step) => step.name === SUMMARY_STEP);
    expect(steps[summaryIndex]?.if).toBe(
      "steps.payload.outputs.payload == 'bun' && !cancelled()",
    );
    expect(summaryIndex).toBeGreaterThan(
      steps.findIndex((step) => step.name === 'Check'),
    );
  });

  it('lists every task of every run summary by duration', () => {
    const fixture = mkTmp('turbo-task-table-');
    writeSummary(fixture, 'first', [
      task('a#build', 'aaaa', 'MISS', [BUILD_START_MS, BUILD_END_MS]),
      task('b#test', 'bbbb', 'HIT', [0, HIT_END_MS]),
    ]);
    writeSummary(fixture, 'second', [
      task('c#test:integration', 'cccc', 'MISS', [0, INTEGRATION_END_MS]),
    ]);
    const stepSummary = join(fixture, 'step-summary.md');

    const result = runStep(SUMMARY_STEP, fixture, [
      ['GITHUB_STEP_SUMMARY', stepSummary],
    ]);

    const table = [
      '### Turbo tasks',
      '',
      '1 of 3 tasks restored from the Turbo cache.',
      '',
      '| Task | Cache | Seconds |',
      '| --- | --- | ---: |',
      '| `c#test:integration` | MISS | 12 |',
      '| `a#build` | MISS | 2.5 |',
      '| `b#test` | HIT | 0 |',
      '',
    ].join('\n');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(table);
    expect(readFileSync(stepSummary, 'utf8')).toBe(table);
  });

  it('writes nothing when Turbo never ran', () => {
    const fixture = mkTmp('turbo-task-table-absent-');
    const stepSummary = join(fixture, 'step-summary.md');

    const result = runStep(SUMMARY_STEP, fixture, [
      ['GITHUB_STEP_SUMMARY', stepSummary],
    ]);

    expect(result.status).toBe(0);
    expect(existsSync(stepSummary)).toBe(false);
  });

  it('fails on an unreadable run summary', () => {
    const fixture = mkTmp('turbo-task-table-malformed-');
    write(fixture, '.turbo/runs/broken.json', '{"tasks": [');

    const result = runStep(SUMMARY_STEP, fixture, [
      ['GITHUB_STEP_SUMMARY', join(fixture, 'step-summary.md')],
    ]);

    expect(result.status).not.toBe(0);
  });
});
