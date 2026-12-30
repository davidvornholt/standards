import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parse } from 'yaml';
import { runProcess, yamlRunScript } from './cli-test-support';
import { ACTUAL_UPSTREAM } from './repository-test-support';

const WORKFLOW = join(ACTUAL_UPSTREAM, '.github/workflows/standards.yml');
const AGGREGATE_STEP = 'Require all standards gates';
const PROOF_STEP = 'Prove a validated pull request result';
const REQUEST_STEP = 'Request missing package caches';
const GATES_HEAD = `(!github.event.pull_request.draft || needs.draft-state.outputs.gate == 'true')`;
const GATE_RUN_CONDITION = `!cancelled() && ${GATES_HEAD} && needs.reuse.outputs.proven != 'true'`;
const STATUS_FUNCTION = /(?:^|\W)(?:!cancelled|always)\(\)/u;
const CACHE_PREFIX_ENVIRONMENT = [
  'BUN_CACHE_PREFIX',
  'PLAYWRIGHT_CACHE_PREFIX',
] as const;
// Main publishes a Next.js compiler snapshot only when it compiled an app that
// fits the snapshot budget. A missing Next.js snapshot therefore cannot request
// publication: in a repository that never produces one, the request would
// repeat on every reused push. The
// Playwright system package snapshot only saves a download: a stale one makes
// apt fetch the changed packages, as it would without the snapshot, so it never
// justifies a publication run either.
const UNTRACKED_CACHE_PREFIXES = [
  'next-trusted-v1-',
  'playwright-apt-v2-',
] as const;

// The aggregator's inputs in a repository without CI_BROWSER_SUITES.
const NO_BROWSER_JOBS = [
  ['BROWSER_PLAN_RESULT', 'skipped'],
  ['BROWSER_RESULT', 'skipped'],
  ['BROWSER_SUITES', ''],
  ['BROWSER_SUITES_MISSING', ''],
] as const;

type Step = {
  readonly env?: Record<string, string>;
  readonly if?: string;
  readonly name?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
};
type Job = {
  readonly 'continue-on-error'?: boolean;
  readonly if?: string;
  readonly name?: string;
  readonly needs?: string | ReadonlyArray<string>;
  readonly outputs?: Record<string, string>;
  readonly permissions?: Record<string, string>;
  readonly steps: ReadonlyArray<Step & { 'continue-on-error'?: boolean }>;
};
type Workflow = {
  readonly concurrency: Record<string, string>;
  readonly jobs: Record<string, Job>;
  readonly on: Record<string, { readonly types?: Array<string> } | null>;
};

const workflow = (): Workflow =>
  parse(readFileSync(WORKFLOW, 'utf8')) as Workflow;
const expression = (body: string): string => `${'$'}{{ ${body} }}`;
const needsOf = (jobs: Workflow['jobs'], id: string): ReadonlyArray<string> => {
  const needs = jobs[id]?.needs ?? [];
  return typeof needs === 'string' ? [needs] : needs;
};

describe('draft pull requests', () => {
  it('run the gate when the pull request becomes ready for review', () => {
    expect(workflow().on.pull_request?.types).toEqual([
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
    ]);
  });

  it('skip every gate unless the draft run gates its head', () => {
    const { jobs } = workflow();
    expect(jobs.quality?.if).toBe(GATE_RUN_CONDITION);
    expect(jobs['nix-discovery']?.if).toEndWith(GATE_RUN_CONDITION);
    for (const id of ['quality', 'nix-discovery', 'required-check']) {
      expect(jobs[id]?.needs).toContain('draft-state');
    }
  });

  it('decide in draft runs only whether the run gates its head', () => {
    const state = workflow().jobs['draft-state'];
    expect(state?.if).toBe('github.event.pull_request.draft');
    expect(state?.needs).toBeUndefined();
    expect(state?.permissions).toEqual({
      actions: 'read',
      'pull-requests': 'read',
    });
    expect(state?.outputs).toEqual({
      gate: expression('steps.state.outputs.gate'),
    });
    // `github.sha` is the merge commit on pull requests, never the head.
    expect(state?.steps[0]?.env).toEqual(
      Object.fromEntries([
        ['GH_TOKEN', expression('github.token')],
        ['HEAD_SHA', expression('github.event.pull_request.head.sha')],
        ['PR_NUMBER', expression('github.event.pull_request.number')],
        ['REPOSITORY', expression('github.repository')],
        ['RUN_ID', expression('github.run_id')],
      ]),
    );
  });

  // `land` waits for the ready run to replace a check that a draft skipped
  // before it was marked ready. A draft run that gates its head may have no
  // ready run, so none of its jobs may be decided before `draft-state`.
  it('decide every other job after the draft run read its pull request', () => {
    const { jobs } = workflow();
    const dependsOnState = (id: string): boolean =>
      needsOf(jobs, id).some(
        (need) => need === 'draft-state' || dependsOnState(need),
      );
    expect(
      Object.keys(jobs).filter(
        (id) => id !== 'draft-state' && !dependsOnState(id),
      ),
    ).toEqual([]);
  });

  // GitHub reports a skipped job as a passing required check. A draft run that
  // skips its gates must therefore never report `check` itself, or it would
  // satisfy the ruleset.
  it('report the aggregator under a name that cannot satisfy the required check', () => {
    const { jobs } = workflow();
    const check = jobs['required-check'];
    // Whatever name GitHub gives a skipped job, it is never the job id `check`.
    expect(Object.keys(jobs)).not.toContain('check');
    expect(check?.if).toBe(`always() && ${GATES_HEAD}`);
    expect(check?.name).toBe(
      expression(
        "github.event.pull_request.draft && needs.draft-state.outputs.gate != 'true' && 'check (runs when ready for review)' || 'check'",
      ),
    );
  });
});

describe('main-push reuse wiring', () => {
  it('proves reuse in a push-only preflight that runs no repository code', () => {
    const { reuse } = workflow().jobs;
    expect(reuse?.if).toBe("!cancelled() && github.event_name == 'push'");
    expect(reuse?.needs).toBe('draft-state');
    // Write access only creates the cache publication dispatch.
    expect(reuse?.permissions).toEqual({
      actions: 'write',
      checks: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(reuse?.outputs).toEqual({
      proven: expression('steps.proof.outputs.proven'),
    });
    expect(reuse?.steps.map((step) => step.name)).toEqual([
      'Checkout the lockfile and sync policy',
      PROOF_STEP,
      REQUEST_STEP,
    ]);
    expect(reuse?.steps[0]?.with).toEqual({
      'persist-credentials': false,
      'sparse-checkout': 'bun.lock\nsync-standards.local.json\n',
      'sparse-checkout-cone-mode': false,
    });
    // A proof error must select the full gate, never fail the run, and cache
    // state must never decide it.
    expect(reuse?.steps[1]?.['continue-on-error']).toBe(true);
    expect(JSON.stringify(reuse?.steps[1])).not.toContain('CACHE');
    // A failed publication request leaves caches stale, never the gate red.
    expect(reuse?.steps[2]?.if).toBe("steps.proof.outputs.proven == 'true'");
    expect(reuse?.steps[2]?.['continue-on-error']).toBe(true);
  });

  it('gates every source-repository and consumer gate on the proof', () => {
    const { jobs } = workflow();
    expect(jobs.quality?.needs).toContain('reuse');
    expect(jobs['browser-suites']?.needs).toContain('reuse');
    expect(jobs['nix-discovery']?.needs).toContain('reuse');
    expect(jobs['required-check']?.needs).toContain('reuse');
  });

  // `reuse` is skipped on every pull request and `draft-state` on every other
  // run, and GitHub's implicit `success()` skips any job with a skipped
  // ancestor. Every job downstream of either must therefore state its own
  // status condition.
  it('keeps every job downstream of the proof on an explicit status condition', () => {
    const { jobs } = workflow();
    const dependsOnSkipped = (id: string): boolean =>
      needsOf(jobs, id).some(
        (need) =>
          need === 'reuse' || need === 'draft-state' || dependsOnSkipped(need),
      );
    const downstream = Object.keys(jobs).filter(dependsOnSkipped);

    expect(
      downstream.toSorted((left, right) => left.localeCompare(right)),
    ).toEqual([
      'browser-suite',
      'browser-suites',
      'nix',
      'nix-discovery',
      'quality',
      'required-check',
      'reuse',
    ]);
    for (const id of downstream) {
      expect(jobs[id]?.if ?? '').toMatch(STATUS_FUNCTION);
    }
  });

  it('records the validated tree first, and only for pull request runs', () => {
    const [checkout, record] = workflow().jobs.quality?.steps ?? [];
    expect(checkout?.uses).toBe('actions/checkout@v7');
    expect(record).toEqual({
      if: "github.event_name == 'pull_request'",
      name: 'Record the validated tree',
      run: 'echo "::notice title=Standards validated tree::$(git rev-parse \'HEAD^{tree}\')"',
    });
  });

  it('checks freshness against the caches the quality job publishes', () => {
    const { jobs } = workflow();
    const requestEnvironment =
      jobs.reuse?.steps.find((step) => step.name === REQUEST_STEP)?.env ?? {};
    const savedKeys = (jobs.quality?.steps ?? [])
      .filter((step) => step.uses?.startsWith('actions/cache/save@'))
      .map((step) => String(step.with?.key))
      .filter(
        (key) =>
          !UNTRACKED_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix)),
      );

    expect(savedKeys).toHaveLength(CACHE_PREFIX_ENVIRONMENT.length);
    for (const variable of CACHE_PREFIX_ENVIRONMENT) {
      const prefix = requestEnvironment[variable] ?? '';
      expect(prefix).not.toBe('');
      expect(savedKeys.filter((key) => key.startsWith(prefix))).toHaveLength(1);
    }
  });
});

describe('cache publication runs', () => {
  it('run as manual dispatches that release pollers never select', () => {
    const { on } = workflow();
    expect(Object.keys(on)).toEqual([
      'pull_request',
      'push',
      'workflow_dispatch',
    ]);
    expect(on.workflow_dispatch).toBeNull();
  });

  it('queue in one group that never cancels a running publication', () => {
    expect(workflow().concurrency).toEqual({
      group: `${expression('github.workflow')}-${expression(
        "github.event_name == 'pull_request' && format('{0}-{1}', github.ref, github.event.pull_request.draft && 'draft' || 'ready') || github.event_name == 'workflow_dispatch' && 'dispatch' || github.sha",
      )}`,
      'cancel-in-progress': expression("github.event_name == 'pull_request'"),
    });
  });
});

describe('check aggregator reuse', () => {
  const results = ['success', 'failure', 'cancelled', 'skipped'] as const;
  const aggregate = (env: Readonly<Record<string, string>>): number =>
    runProcess(
      'bash',
      ACTUAL_UPSTREAM,
      ['-euo', 'pipefail', '-c', yamlRunScript(WORKFLOW, AGGREGATE_STEP)],
      { ...process.env, ...env },
    ).status;

  it('requires each listed browser suite to pass or to have a stored result', () => {
    const listed = '["@example/web"]';
    for (const [plan, missing, suites, accepted] of [
      ['success', listed, 'success', true],
      ['success', '[]', 'skipped', true],
      ['success', listed, 'failure', false],
      ['success', listed, 'cancelled', false],
      ['success', listed, 'skipped', false],
      ['failure', '', 'skipped', false],
      ['skipped', '', 'skipped', false],
    ] as const) {
      const status = aggregate(
        Object.fromEntries([
          ['BROWSER_PLAN_RESULT', plan],
          ['BROWSER_RESULT', suites],
          ['BROWSER_SUITES', listed],
          ['BROWSER_SUITES_MISSING', missing],
          ['EVENT_NAME', 'pull_request'],
          ['IS_SOURCE_REPOSITORY', 'false'],
          ['NIX_DISCOVERY_RESULT', 'skipped'],
          ['NIX_NEEDED', ''],
          ['NIX_RESULT', 'skipped'],
          ['QUALITY_RESULT', 'success'],
          ['REUSE_PROVEN', ''],
          ['REUSE_RESULT', 'skipped'],
        ]),
      );
      expect(status).toBe(accepted ? 0 : 1);
    }
  });

  // Every combination of the aggregator's reuse-relevant inputs.
  const reuseCases = Object.entries({
    eventName: ['push', 'pull_request'],
    isSourceRepository: ['true', 'false'],
    qualityResult: results,
    reuseProven: ['true', 'false', ''],
    reuseResult: results,
  }).reduce<ReadonlyArray<Readonly<Record<string, string>>>>(
    (cases, [axis, values]) =>
      cases.flatMap((partial) =>
        values.map((value) => ({ ...partial, [axis]: value })),
      ),
    [{}],
  );

  it('accepts a skipped gate only for a proven reuse on a main push', () => {
    for (const testCase of reuseCases) {
      const reused =
        testCase.qualityResult === 'skipped' &&
        testCase.eventName === 'push' &&
        testCase.reuseResult === 'success' &&
        testCase.reuseProven === 'true';
      const ranNixResult =
        testCase.isSourceRepository === 'true' ? 'success' : 'skipped';
      const nixResult = reused ? 'skipped' : ranNixResult;
      const status = aggregate(
        Object.fromEntries([
          ...NO_BROWSER_JOBS,
          ['EVENT_NAME', testCase.eventName],
          ['IS_SOURCE_REPOSITORY', testCase.isSourceRepository],
          ['NIX_DISCOVERY_RESULT', nixResult],
          ['NIX_NEEDED', ''],
          ['NIX_RESULT', nixResult],
          ['QUALITY_RESULT', testCase.qualityResult],
          ['REUSE_PROVEN', testCase.reuseProven],
          ['REUSE_RESULT', testCase.reuseResult],
        ]),
      );

      expect(status).toBe(
        reused || testCase.qualityResult === 'success' ? 0 : 1,
      );
    }
  });

  it('rejects a source-repository reuse whose Nix gates still ran', () => {
    for (const nixResult of results.filter((result) => result !== 'skipped')) {
      expect(
        aggregate(
          Object.fromEntries([
            ...NO_BROWSER_JOBS,
            ['EVENT_NAME', 'push'],
            ['IS_SOURCE_REPOSITORY', 'true'],
            ['NIX_DISCOVERY_RESULT', nixResult],
            ['NIX_NEEDED', ''],
            ['NIX_RESULT', nixResult],
            ['QUALITY_RESULT', 'skipped'],
            ['REUSE_PROVEN', 'true'],
            ['REUSE_RESULT', 'success'],
          ]),
        ),
      ).toBe(1);
    }
  });
});

describe('browser test results', () => {
  it('keeps browser test results only from a failed check, for a few days', () => {
    const steps = workflow().jobs.quality?.steps ?? [];
    const names = steps.map((step) => step.name);
    const upload = steps.find(
      (step) => step.name === 'Upload the browser test results',
    );
    expect(names.indexOf('Upload the browser test results')).toBe(
      names.indexOf('Check') + 1,
    );
    expect(upload).toEqual({
      name: 'Upload the browser test results',
      if: "steps.payload.outputs.payload == 'bun' && failure() && steps.check.outcome == 'failure' && steps.browser-suite.outputs.present == 'true'",
      uses: 'actions/upload-artifact@v7',
      with: {
        name: `browser-test-results-${expression('github.run_attempt')}`,
        path: 'apps/*/test-results/\npackages/*/test-results/\n',
        'if-no-files-found': 'ignore',
        'retention-days': 5,
      },
    });
  });
});
