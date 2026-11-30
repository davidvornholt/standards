// The deploy workflow decides from live GitHub state whether a finished PR
// preview build deploys, removes, or leaves a preview. These cases pin that
// decision against a stand-in GitHub API.

import { afterEach, describe, expect, it } from 'bun:test';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  type GhFixtures,
  ghFixtures,
  PR_PREVIEW_DEPLOY,
  runStep,
} from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const REPOSITORY = 'owner/app';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const MERGE_BASE = 'c'.repeat(40);
const RUN_ID = '100';
const BRANCH = 'feature';
const BUILD_PATH = '.github/workflows/pr-preview-build.yml';
const PREVIEW_FILES = [
  '.github/actions/pr-preview-config/action.yml',
  '.github/actions/pr-preview-ssh/action.yml',
  '.github/workflows/pr-preview-build.yml',
  '.github/workflows/pr-preview-deploy.yml',
];

type Scenario = {
  readonly conclusion?: string;
  readonly build?: string;
  readonly teardown?: string;
  // The attempt whose end started the deploy, and the run's latest attempt.
  readonly attempt?: number;
  readonly runAttempt?: number;
  readonly path?: string;
  readonly listsPullRequest?: boolean;
  // Whether GitHub still links the head commit to the pull request.
  readonly commitLinked?: boolean;
  // Another pull request whose branch points at the same commit.
  readonly sibling?: boolean;
  readonly pullRequest?: Record<string, unknown>;
  readonly newerRun?: {
    readonly branch?: string;
    readonly conclusion?: string | null;
    // The page of the run list it appears on, after a full first page.
    readonly secondPage?: boolean;
  };
  readonly changedFile?: string;
};

const buildRun = (
  id: number,
  runNumber: number,
  conclusion: string | null,
  branch = BRANCH,
) => ({
  id,
  runNumber,
  conclusion,
  path: BUILD_PATH,
  headBranch: branch,
  headRepository: { fullName: REPOSITORY },
});

const openPullRequest = {
  number: 7,
  state: 'open',
  draft: false,
  labels: [{ name: 'pr-preview' }],
  base: { ref: 'main', repo: { fullName: REPOSITORY } },
  head: { ref: BRANCH, sha: HEAD, repo: { fullName: REPOSITORY } },
};

// The finished run and the jobs of the attempt that started the deploy.
const setRun = (gh: GhFixtures, repo: string, scenario: Scenario): void => {
  const conclusion = scenario.conclusion ?? 'success';
  const attempt = scenario.attempt ?? 1;
  gh.set(`${repo}/actions/runs/${RUN_ID}`, {
    id: Number(RUN_ID),
    path: scenario.path ?? BUILD_PATH,
    event: 'pull_request',
    status: 'completed',
    conclusion,
    runAttempt: scenario.runAttempt ?? attempt,
    runNumber: 10,
    headSha: HEAD,
    headBranch: BRANCH,
    headRepository: { fullName: REPOSITORY },
    pullRequests:
      scenario.listsPullRequest === false
        ? []
        : [{ number: 7, head: { ref: BRANCH } }],
  });
  gh.set(
    `${repo}/actions/runs/${RUN_ID}/attempts/${attempt}/jobs?per_page=100`,
    {
      jobs: [
        { name: 'build', conclusion: scenario.build ?? conclusion },
        { name: 'teardown', conclusion: scenario.teardown ?? 'skipped' },
      ],
    },
  );
};

const fixturesFor = (scenario: Scenario): GhFixtures => {
  const gh = ghFixtures();
  const repo = `repos/${REPOSITORY}`;
  const conclusion = scenario.conclusion ?? 'success';
  setRun(gh, repo, scenario);
  const pullRequest = { ...openPullRequest, ...scenario.pullRequest };
  gh.set(`${repo}/commits/${HEAD}/pulls?per_page=100`, [
    ...(scenario.commitLinked === false ? [] : [pullRequest]),
    ...(scenario.sibling === true
      ? [
          {
            ...openPullRequest,
            number: 8,
            head: { ...openPullRequest.head, ref: 'sibling' },
          },
        ]
      : []),
  ]);
  gh.set(`${repo}/pulls?state=all&head=owner:${BRANCH}&per_page=100`, [
    pullRequest,
  ]);
  gh.set(`${repo}/pulls/7`, pullRequest);
  const runs = `${repo}/actions/workflows/pr-preview-build.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=100`;
  const newer =
    scenario.newerRun === undefined
      ? []
      : [
          buildRun(
            101,
            11,
            scenario.newerRun.conclusion ?? null,
            scenario.newerRun.branch,
          ),
        ];
  const fullPage = Array.from({ length: 100 }, (_, index) =>
    buildRun(index + 1, index + 1, 'success'),
  );
  if (scenario.newerRun?.secondPage === true) {
    gh.set(runs, { workflowRuns: fullPage });
    gh.page(runs, 2, {
      workflowRuns: [buildRun(Number(RUN_ID), 10, conclusion), ...newer],
    });
  } else {
    gh.set(runs, {
      workflowRuns: [buildRun(Number(RUN_ID), 10, conclusion), ...newer],
    });
  }
  gh.set(`${repo}/compare/main...${HEAD}`, {
    mergeBaseCommit: { sha: MERGE_BASE },
  });
  for (const path of PREVIEW_FILES) {
    gh.set(`${repo}/contents/${path}?ref=${MERGE_BASE}`, { sha: `${path}-1` });
    gh.set(`${repo}/contents/${path}?ref=${HEAD}`, {
      sha: path === scenario.changedFile ? `${path}-2` : `${path}-1`,
    });
  }
  return gh;
};

const select = (scenario: Scenario) =>
  runStep(
    {
      file: PR_PREVIEW_DEPLOY,
      step: 'Select the preview operation',
      cwd: mkTmp('pr-preview-select-'),
      gh: fixturesFor(scenario),
      env: [
        ['DEFAULT_BRANCH', 'main'],
        ['GH_TOKEN', 'token'],
        ['HEAD_SHA', HEAD],
        ['REPOSITORY', REPOSITORY],
        ['RUN_ATTEMPT', String(scenario.attempt ?? 1)],
        ['RUN_ID', RUN_ID],
      ],
    },
    process.env,
  );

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
    const { result, outputs } = select({ newerRun: {} });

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
      newerRun: { conclusion: 'success' },
    });

    expect(result.status).toBe(0);
    expect(outputs).toEqual({ mode: 'none' });
    expect(result.stdout).toContain(
      'A newer run for pull request 7 replaced run 100, which ended with failure',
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
