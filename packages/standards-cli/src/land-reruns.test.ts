import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import process from 'node:process';
import { cleanupTmpDirs } from './cli-test-support';
import type { FakeRun } from './land-fake-gh-test-support';
import {
  CI,
  calls,
  check,
  createLand,
  type Land,
  land,
  mergeCall,
  mergeCalls,
} from './land-test-support';

let fixture: Land;

beforeEach(() => {
  fixture = createLand(process.env);
  fixture.pr.state = 'OPEN';
});

afterEach(() => {
  cleanupTmpDirs();
});

const sync = check({ name: 'sync', run: 2 });
const quality = (status: string, conclusion: string): Record<string, string> =>
  check({ name: 'quality', status, conclusion });

const standards = (fields: Partial<FakeRun> = {}): FakeRun => ({
  id: 1,
  name: 'Standards',
  event: 'pull_request',
  status: 'queued',
  conclusion: null,
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  workflow_id: 7,
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  head_branch: 'feature/topic',
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  updated_at: '2020-01-01T00:00:00Z',
  ...fields,
});

const completed = (
  conclusion: string,
  fields: Partial<FakeRun> = {},
): FakeRun => standards({ status: 'completed', conclusion, ...fields });

// A run that completed a moment ago.
const justCompleted = (conclusion: string): FakeRun =>
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  completed(conclusion, { updated_at: new Date().toISOString() });

const runLookups = (): number =>
  calls(fixture, 'api').filter((call) => call[1]?.includes('/actions/runs?'))
    .length;

describe('standards land while a workflow run on the head is unfinished', () => {
  it('waits for a rerun that shows no checks yet, then refuses its failure', () => {
    Object.assign(fixture.pr, {
      statusCheckRollup: [sync],
      polls: [
        {},
        { statusCheckRollup: [sync, quality('QUEUED', '')] },
        {
          mergeStateStatus: 'UNSTABLE',
          statusCheckRollup: [sync, quality('COMPLETED', 'FAILURE')],
        },
      ],
    });
    fixture.github.workflowRuns = [[standards()]];
    const result = land(fixture, ['123']);
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).toContain('Waiting for Standards on');
    expect(result.stderr).toContain('Not merging PR #123: quality failed');
    expect(mergeCalls(fixture)).toEqual([]);
  });

  it('merges as soon as the run succeeds', () => {
    Object.assign(fixture.pr, { statusCheckRollup: [sync] });
    fixture.github.workflowRuns = [
      [standards({ status: 'in_progress' })],
      [justCompleted('success')],
    ];
    const result = land(fixture, ['123']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Waiting for Standards on');
    expect(mergeCalls(fixture)).toEqual([mergeCall(fixture)]);
    expect(runLookups()).toBe(2);
  });

  it('reads the checks again after the run completes, then refuses its failure', () => {
    Object.assign(fixture.pr, {
      statusCheckRollup: [sync],
      polls: [
        {},
        {},
        {
          mergeStateStatus: 'UNSTABLE',
          statusCheckRollup: [sync, quality('COMPLETED', 'FAILURE')],
        },
      ],
    });
    fixture.github.workflowRuns = [[standards()], [justCompleted('failure')]];
    const result = land(fixture, ['123']);
    expect(result.status, result.stdout).toBe(1);
    expect(result.stderr).toContain('Not merging PR #123: quality failed');
    expect(mergeCalls(fixture)).toEqual([]);
  });

  it('reads the checks again after a run it never saw unfinished completes', () => {
    Object.assign(fixture.pr, {
      statusCheckRollup: [sync],
      polls: [
        {},
        {
          mergeStateStatus: 'UNSTABLE',
          statusCheckRollup: [sync, quality('COMPLETED', 'FAILURE')],
        },
      ],
    });
    fixture.github.workflowRuns = [[justCompleted('failure')]];
    const result = land(fixture, ['123']);
    expect(result.status, result.stdout).toBe(1);
    expect(result.stderr).toContain('Not merging PR #123: quality failed');
    expect(mergeCalls(fixture)).toEqual([]);
  });

  it('ignores runs that no pull request event of its branch started', () => {
    Object.assign(fixture.pr, { statusCheckRollup: [sync] });
    fixture.github.workflowRuns = [
      [
        standards({ event: 'workflow_run' }),
        // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
        standards({ event: 'push', head_branch: 'other' }),
      ],
    ];
    const result = land(fixture, ['123']);
    expect(result.status, result.stderr).toBe(0);
    expect(mergeCalls(fixture)).toEqual([mergeCall(fixture)]);
  });

  it('merges past an unfinished run with --no-wait without looking it up', () => {
    Object.assign(fixture.pr, { statusCheckRollup: [sync] });
    fixture.github.workflowRuns = [[standards()]];
    const result = land(fixture, ['123', '--no-wait']);
    expect(result.status, result.stderr).toBe(0);
    expect(mergeCalls(fixture)).toEqual([mergeCall(fixture)]);
    expect(runLookups()).toBe(0);
  });
});

describe('standards land after a run that failed without a check', () => {
  it.each([
    ['startup_failure', 'startup failure'],
    ['action_required', 'action required'],
    ['cancelled', 'cancelled'],
  ])(
    'refuses a run that ended with %s and shows no check',
    (conclusion, shown) => {
      Object.assign(fixture.pr, { statusCheckRollup: [sync] });
      fixture.github.workflowRuns = [[completed(conclusion)]];
      const result = land(fixture, ['123']);
      expect(result.status, result.stdout).toBe(1);
      expect(result.stderr).toContain(
        `Not merging PR #123: Standards (${shown}) failed`,
      );
      expect(mergeCalls(fixture)).toEqual([]);
    },
  );

  it('merges past a cancelled run that a newer run of its workflow replaced', () => {
    Object.assign(fixture.pr, { statusCheckRollup: [sync] });
    fixture.github.workflowRuns = [
      [completed('success', { id: 2 }), completed('cancelled')],
    ];
    const result = land(fixture, ['123']);
    expect(result.status, result.stderr).toBe(0);
    expect(mergeCalls(fixture)).toEqual([mergeCall(fixture)]);
  });

  it("doesn't let a run of another workflow or event replace a cancelled one", () => {
    Object.assign(fixture.pr, { statusCheckRollup: [sync] });
    fixture.github.workflowRuns = [
      [
        // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
        completed('success', { id: 3, workflow_id: 8 }),
        completed('success', { id: 2, event: 'push' }),
        completed('cancelled'),
      ],
    ];
    const result = land(fixture, ['123']);
    expect(result.status, result.stdout).toBe(1);
    expect(mergeCalls(fixture)).toEqual([]);
  });

  it("doesn't let a skipped run or a cancelled one before it replace a failed one", () => {
    Object.assign(fixture.pr, { statusCheckRollup: [sync] });
    fixture.github.workflowRuns = [
      [
        completed('skipped', { id: 3 }),
        completed('cancelled', { id: 2 }),
        completed('startup_failure'),
      ],
    ];
    const result = land(fixture, ['123']);
    expect(result.status, result.stdout).toBe(1);
    expect(mergeCalls(fixture)).toEqual([]);
  });

  it("merges past a failed run whose check an older run's rerun replaced", () => {
    fixture.github.runFiles = { '1': CI, '2': CI, '3': CI };
    Object.assign(fixture.pr, {
      statusCheckRollup: [
        check({ name: 'sync', run: 3 }),
        {
          ...check({ name: 'quality', run: 1 }),
          startedAt: '2020-01-01T02:00:00Z',
        },
        {
          ...check({ name: 'quality', conclusion: 'FAILURE', run: 2 }),
          startedAt: '2020-01-01T01:00:00Z',
        },
      ],
    });
    fixture.github.workflowRuns = [
      [completed('failure', { id: 2 }), completed('success', { id: 1 })],
    ];
    const result = land(fixture, ['123']);
    expect(result.status, result.stderr).toBe(0);
    expect(mergeCalls(fixture)).toEqual([mergeCall(fixture)]);
  });
});
