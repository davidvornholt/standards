// The deploy workflow decides from live GitHub state whether a finished PR
// preview build deploys, removes, or leaves a preview. These cases pin that
// decision against a stand-in GitHub API.

import { afterEach, describe, expect, it } from 'bun:test';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  BRANCH,
  fixturesFor,
  HEAD,
  OTHER_HEAD,
  PREVIEW_FILES,
  REPOSITORY,
  RUN_ID,
  type Scenario,
  select as selectWith,
} from './pr-preview-select-test-support';
import { PR_PREVIEW_DEPLOY, runStep } from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const select = (scenario: Scenario) => selectWith(scenario, process.env);

describe('pr-preview deploy selection', () => {
  it('deploys the newest successful build of the current head', () => {
    const { result, outputs } = select({});

    expect(result.status).toBe(0);
    expect(outputs).toEqual({
      mode: 'deploy',
      reason: 'built',
      'pull-request': '7',
      'head-sha': HEAD,
      'run-id': RUN_ID,
      'run-attempt': '1',
    });
  });

  it.each(PREVIEW_FILES)(
    'removes the preview when the pull request changes %s',
    (changedFile) => {
      const { result, outputs } = select({ changedFile });

      expect(result.status).toBe(0);
      expect(outputs.mode).toBe('destroy');
      expect(outputs.reason).toBe('preview-files');
    },
  );

  it('deploys a successful build even when a newer run of the head is queued', () => {
    const { result, outputs } = select({ newerRun: { build: 'queued' } });

    expect(result.status).toBe(0);
    expect(outputs.mode).toBe('deploy');
  });

  it('picks the pull request of the run branch when two branches share the commit', () => {
    const { result, outputs } = select({
      build: 'skipped',
      teardown: 'success',
      listsPullRequest: false,
      // GitHub links the commit only to the other branch's open pull request.
      commitLinked: false,
      sibling: true,
      pullRequest: { state: 'closed' },
    });

    expect(result.status).toBe(0);
    expect(outputs.mode).toBe('destroy');
    expect(outputs['pull-request']).toBe('7');
  });

  it('finds a closed pull request through its head branch', () => {
    const { result, outputs } = select({
      build: 'skipped',
      teardown: 'success',
      listsPullRequest: false,
      commitLinked: false,
      pullRequest: { state: 'closed' },
    });

    expect(result.status).toBe(0);
    expect(outputs.mode).toBe('destroy');
    expect(outputs['pull-request']).toBe('7');
  });
});

describe('pr-preview deploy selection after a failed build', () => {
  it.each<[string, Scenario]>([
    ['the build fails', { conclusion: 'failure' }],
    ['the build times out', { conclusion: 'timed_out' }],
    ['a build is cancelled without a newer run', { conclusion: 'cancelled' }],
    [
      'a cancelled build has only a newer run of another branch',
      { conclusion: 'cancelled', newerRun: { branch: 'other' } },
    ],
    [
      'a cancelled build has only a newer run that skipped',
      { conclusion: 'cancelled', newerRun: { conclusion: 'skipped' } },
    ],
    [
      // A title edit starts a run whose jobs then skip, so while it waits it
      // must not keep the failed build's preview.
      'a failed build has only a newer run that is still queued',
      { conclusion: 'failure', newerRun: { build: 'queued' } },
    ],
    [
      'a failed build has only a newer run whose build job skipped',
      {
        conclusion: 'failure',
        newerRun: { conclusion: 'success', build: 'skipped' },
      },
    ],
  ])('removes the preview when %s', (_label, scenario) => {
    const { result, outputs } = select(scenario);

    expect(result.status).toBe(0);
    expect(outputs.mode).toBe('destroy');
    expect(outputs.reason).toBe('build-failed');
  });

  it('removes the preview of a closed pull request that the run no longer lists', () => {
    const { result, outputs } = select({
      build: 'skipped',
      teardown: 'success',
      listsPullRequest: false,
      pullRequest: { state: 'closed' },
    });

    expect(result.status).toBe(0);
    expect(outputs.mode).toBe('destroy');
    expect(outputs.reason).toBe('ineligible');
    expect(outputs['pull-request']).toBe('7');
  });

  it.each<[string, Scenario]>([
    [
      'a teardown for a pull request that qualifies again',
      { build: 'skipped', teardown: 'success' },
    ],
    [
      'a build of a head that was replaced',
      {
        pullRequest: {
          head: {
            ref: BRANCH,
            sha: OTHER_HEAD,
            repo: { fullName: REPOSITORY },
          },
        },
      },
    ],
    [
      'a build of a pull request that stopped qualifying',
      { pullRequest: { draft: true } },
    ],
    [
      'a cancelled build that a newer run replaced',
      { conclusion: 'cancelled', newerRun: {} },
    ],
    [
      'a build that timed out after a newer run started',
      { conclusion: 'timed_out', newerRun: {} },
    ],
    [
      'a successful rerun of an older build after a newer build failed',
      {
        attempt: 2,
        newerRun: { conclusion: 'failure', build: 'completed' },
      },
    ],
    [
      'a cancelled build that a newer run on a later page replaced',
      { conclusion: 'cancelled', newerRun: { secondPage: true } },
    ],
    ['a run that has a newer attempt', { runAttempt: 2 }],
    [
      'a pull request from a fork',
      {
        pullRequest: {
          head: { ref: BRANCH, sha: HEAD, repo: { fullName: 'fork/app' } },
        },
      },
    ],
  ])('leaves the preview alone for %s', (_label, scenario) => {
    const { result, outputs } = select(scenario);

    expect(result.status).toBe(0);
    expect(outputs).toEqual({ mode: 'none' });
  });

  // Run 101 built the head and deployed it. Someone then reruns the older run
  // 100 for the same head, and its second attempt fails.
  it('keeps the preview a newer run deployed when a rerun of an older run fails', () => {
    const { result, outputs } = select({
      conclusion: 'failure',
      attempt: 2,
      newerRun: { conclusion: 'success', build: 'completed' },
    });

    expect(result.status).toBe(0);
    expect(outputs).toEqual({ mode: 'none' });
    expect(result.stdout).toContain(
      'The newer run 101 for pull request 7 decides its preview instead of run 100, which ended with failure',
    );
  });

  it('fails for a run of another workflow with the same name', () => {
    const { result, outputs } = select({
      path: '.github/workflows/impostor.yml',
    });

    expect(result.status).not.toBe(0);
    expect(outputs).toEqual({ mode: 'none' });
  });
});

describe('pr-preview deploy selection on API errors', () => {
  it('fails instead of guessing when the merge base is unknown', () => {
    const gh = fixturesFor({});
    gh.set(`repos/${REPOSITORY}/compare/main...${HEAD}`, {});
    const { result, outputs } = runStep(
      {
        file: PR_PREVIEW_DEPLOY,
        step: 'Select the preview operation',
        cwd: mkTmp('pr-preview-select-'),
        gh,
        env: [
          ['DEFAULT_BRANCH', 'main'],
          ['GH_TOKEN', 'token'],
          ['HEAD_SHA', HEAD],
          ['REPOSITORY', REPOSITORY],
          ['RUN_ATTEMPT', '1'],
          ['RUN_ID', RUN_ID],
        ],
      },
      process.env,
    );

    expect(result.status).not.toBe(0);
    expect(outputs).toEqual({ mode: 'none' });
  });
});
