// Fixtures for the deploy workflow's selection step: a finished build run,
// its pull request, the head's other build runs, and the preview files, all
// served by the stand-in GitHub API.

import { mkTmp } from './cli-test-support';
import {
  type GhFixtures,
  ghFixtures,
  PR_PREVIEW_DEPLOY,
  runStep,
} from './pr-preview-test-support';

export const REPOSITORY = 'owner/app';
const SHA_LENGTH = 40;
export const HEAD = 'a'.repeat(SHA_LENGTH);
export const OTHER_HEAD = 'b'.repeat(SHA_LENGTH);
export const MERGE_BASE = 'c'.repeat(SHA_LENGTH);
export const RUN_ID = '100';
const RUN_NUMBER = 10;
const NEWER_RUN_ID = 101;
// Runs of another branch fill the first page with IDs and numbers from here.
const OTHER_RUN_ID = 200;
const OTHER_RUN_NUMBER = 20;
const PAGE_SIZE = 100;
export const BRANCH = 'feature';
export const BUILD_PATH = '.github/workflows/pr-preview-build.yml';
export const PREVIEW_FILES = [
  '.github/actions/pr-preview-config/action.yml',
  '.github/actions/pr-preview-ssh/action.yml',
  '.github/workflows/pr-preview-build.yml',
  '.github/workflows/pr-preview-deploy.yml',
];

export type Scenario = {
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
    // The state of its build job, in_progress by default.
    readonly build?: 'queued' | 'in_progress' | 'completed' | 'skipped';
    // The page of the run list it appears on, after a full first page.
    readonly secondPage?: boolean;
  };
  readonly changedFile?: string;
};

export const buildRun = (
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

export const openPullRequest = {
  number: 7,
  state: 'open',
  draft: false,
  labels: [{ name: 'pr-preview' }],
  base: { ref: 'main', repo: { fullName: REPOSITORY } },
  head: { ref: BRANCH, sha: HEAD, repo: { fullName: REPOSITORY } },
};

// The finished run and the jobs of the attempt that started the deploy.
export const setRun = (
  gh: GhFixtures,
  repo: string,
  scenario: Scenario,
): void => {
  const conclusion = scenario.conclusion ?? 'success';
  const attempt = scenario.attempt ?? 1;
  gh.set(`${repo}/actions/runs/${RUN_ID}`, {
    id: Number(RUN_ID),
    path: scenario.path ?? BUILD_PATH,
    event: 'pull_request',
    status: 'completed',
    conclusion,
    runAttempt: scenario.runAttempt ?? attempt,
    runNumber: RUN_NUMBER,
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

// The build runs of the head: this one and any newer run, whose build job
// state is served too. A newer run on the second page follows a full first
// page of another branch's runs, so only a paginated read finds it.
export const setRuns = (
  gh: GhFixtures,
  repo: string,
  scenario: Scenario,
): void => {
  const runs = `${repo}/actions/workflows/pr-preview-build.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=100`;
  const own = buildRun(
    Number(RUN_ID),
    RUN_NUMBER,
    scenario.conclusion ?? 'success',
  );
  const { newerRun } = scenario;
  const newer =
    newerRun === undefined
      ? []
      : [
          buildRun(
            NEWER_RUN_ID,
            RUN_NUMBER + 1,
            newerRun.conclusion ?? null,
            newerRun.branch,
          ),
        ];
  if (newerRun !== undefined) {
    const state = newerRun.build ?? 'in_progress';
    gh.set(`${repo}/actions/runs/${NEWER_RUN_ID}/jobs?per_page=100`, {
      jobs: [
        {
          name: 'build',
          status: state === 'skipped' ? 'completed' : state,
          conclusion: {
            queued: null,
            // biome-ignore lint/style/useNamingConvention: GitHub's job status.
            in_progress: null,
            completed: newerRun.conclusion ?? 'success',
            skipped: 'skipped',
          }[state],
        },
      ],
    });
  }
  if (newerRun?.secondPage === true) {
    const otherBranch = Array.from({ length: PAGE_SIZE }, (_, index) =>
      buildRun(
        OTHER_RUN_ID + index,
        OTHER_RUN_NUMBER + index,
        'success',
        'other',
      ),
    );
    gh.set(runs, { workflowRuns: otherBranch });
    gh.page(runs, 2, { workflowRuns: [own, ...newer] });
  } else {
    gh.set(runs, { workflowRuns: [own, ...newer] });
  }
};

export const fixturesFor = (scenario: Scenario): GhFixtures => {
  const gh = ghFixtures();
  const repo = `repos/${REPOSITORY}`;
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
  setRuns(gh, repo, scenario);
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

export const select = (
  scenario: Scenario,
  baseEnv: Readonly<Record<string, string | undefined>>,
) =>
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
    baseEnv,
  );
