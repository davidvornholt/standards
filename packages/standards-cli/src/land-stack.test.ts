import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import process from 'node:process';
import { cleanupTmpDirs } from './cli-test-support';
import {
  branchExists,
  calls,
  check,
  createLand,
  git,
  type Land,
  land,
  mergeCalls,
} from './land-test-support';

let fixture: Land;

beforeEach(() => {
  fixture = createLand(process.env);
  Object.assign(fixture.pr, { state: 'OPEN' });
});

afterEach(() => {
  cleanupTmpDirs();
});

type Member = { readonly number: number; readonly merged: boolean };

// Each lookup of the stack's members applies the next list.
const inStack = (...members: Array<Array<Member>>): void => {
  fixture.github.stack = { number: 7, members };
};

const asyncMergeCalls = (): Array<Array<string>> =>
  calls(fixture, 'api', '-X', 'PUT');

describe('standards land on a pull request in a GitHub stack', () => {
  it('squash-merges the bottom of the stack through the async merge', () => {
    inStack([
      { number: 123, merged: false },
      { number: 124, merged: false },
    ]);
    git(fixture, ['switch', 'feature/topic']);
    const result = land(fixture, ['123']);
    expect(result.status, result.stderr).toBe(0);
    expect(mergeCalls(fixture)).toEqual([]);
    expect(
      calls(fixture, 'api', 'repos/test/repo/pulls/123/merge-async/u-1'),
    ).toHaveLength(1);
    expect(asyncMergeCalls()).toEqual([
      [
        'api',
        '-X',
        'PUT',
        'repos/test/repo/pulls/123/merge-async',
        '-f',
        'merge_method=squash',
        '-f',
        `sha=${String(fixture.pr.headRefOid)}`,
      ],
    ]);
    expect(result.stdout).toContain(
      'Merging PR #123 from the bottom of GitHub stack 7.',
    );
    expect(result.stdout).toContain('GitHub rebases #124 onto the new base');
    expect(result.stdout).toContain('PR #123 is merged as fffffff.');
    expect(branchExists(fixture)).toBe(false);
  });

  it('lands a pull request once those below it are merged', () => {
    inStack([
      { number: 122, merged: true },
      { number: 123, merged: false },
    ]);
    const result = land(fixture, ['123']);
    expect(result.status, result.stderr).toBe(0);
    expect(asyncMergeCalls()).toHaveLength(1);
    expect(result.stdout).not.toContain('GitHub rebases');
  });

  it('refuses a pull request above an unmerged one before it waits', () => {
    inStack([
      { number: 122, merged: false },
      { number: 123, merged: false },
    ]);
    Object.assign(fixture.pr, {
      statusCheckRollup: [check({ status: 'IN_PROGRESS', conclusion: '' })],
    });
    const result = land(fixture, ['123']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'PR #123 is in GitHub stack 7 above unmerged #122',
    );
    expect(result.stdout).not.toContain('Waiting');
    expect(asyncMergeCalls()).toEqual([]);
    expect(branchExists(fixture)).toBe(true);
  });

  it('reports why GitHub did not merge', () => {
    inStack([{ number: 123, merged: false }]);
    fixture.github.asyncMerge = ['pending', 'failed'];
    const result = land(fixture, ['123']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "GitHub didn't merge PR #123: Merge conflict.",
    );
    expect(result.stderr).toContain('PR #123 was not merged.');
    expect(branchExists(fixture)).toBe(true);
  });

  it('leaves a queued merge to a later run', () => {
    inStack([{ number: 123, merged: false }]);
    fixture.github.asyncMerge = ['enqueued'];
    const result = land(fixture, ['123']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "GitHub accepted PR #123 but hasn't merged it yet.",
    );
    expect(branchExists(fixture)).toBe(true);
  });

  it('refuses when the stack gains a pull request below it during the wait', () => {
    inStack(
      [{ number: 123, merged: false }],
      [
        { number: 122, merged: false },
        { number: 123, merged: false },
      ],
    );
    const result = land(fixture, ['123']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('above unmerged #122');
    expect(asyncMergeCalls()).toEqual([]);
  });

  it('leaves a merge whose state it cannot read to a later run', () => {
    inStack([{ number: 123, merged: false }]);
    fixture.github.asyncMerge = ['pending', 'error'];
    const result = land(fixture, ['123']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Cannot read the state of the merge: gh: Not Found (HTTP 404)',
    );
    expect(result.stderr).toContain(
      "GitHub accepted PR #123 but hasn't merged it yet.",
    );
  });
});

describe('standards land on a GitHub stack behind its base', () => {
  it('stops when the pull request joined a stack while land waited', () => {
    fixture.github.stack = {
      number: 7,
      joinsAfter: 1,
      members: [[{ number: 123, merged: false }]],
    };
    Object.assign(fixture.pr, { mergeStateStatus: 'BEHIND' });
    const result = land(fixture, ['123']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('it is in GitHub stack 7');
    expect(calls(fixture, 'pr', 'update-branch')).toEqual([]);
  });

  it('stops instead of adding a merge commit', () => {
    inStack([
      { number: 123, merged: false },
      { number: 124, merged: false },
    ]);
    for (const behind of [
      { mergeStateStatus: 'BEHIND' },
      { mergeStateStatus: 'CLEAN', behindBy: [2] },
    ]) {
      const { behindBy, ...pr } = behind;
      Object.assign(fixture.pr, pr);
      fixture.github.behindBy = behindBy ?? [0];
      const result = land(fixture, ['123']);
      expect(result.status, JSON.stringify(behind)).toBe(1);
      expect(result.stderr).toContain(
        'PR #123 lacks commits of its base branch, and it is in GitHub stack 7',
      );
      expect(result.stderr).toContain(
        'Run `gh stack checkout 7`, `gh stack rebase` and `gh stack push`',
      );
      expect(calls(fixture, 'pr', 'update-branch')).toEqual([]);
      expect(asyncMergeCalls()).toEqual([]);
    }
  });
});
