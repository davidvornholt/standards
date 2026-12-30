// The workflow runs on a pull request's head whose checks land can't judge yet.
// Rerunning a run's failed jobs drops their failed checks from the pull request
// at once, and the new attempt shows its checks only seconds later, without
// changing the pull request's update time. A run waiting in a concurrency group
// shows no checks either. So checks that look settled can still be missing some.
//
// The checks are read before the runs, so a run that finished in between may
// have reported checks they lack. The run's own conclusion settles that: a run
// that succeeded has no failed check to miss, so land needn't read again. For a
// run that just ended otherwise, land reads the checks again until they show why.

import { type Check, isUnsuccessful } from './land-checks';
import {
  GREEN,
  type LandContext,
  QUIET_SECONDS,
  type Repository,
  run,
  runIdOf,
  secondsToMs,
  timestamp,
} from './land-context';

// Runs on the head that report checks on the pull request, as in
// land-workflows.ts.
const PR_EVENTS: ReadonlySet<string> = new Set([
  'pull_request',
  'pull_request_target',
  'push',
]);
const RUNS_PER_PAGE = 100;

type WorkflowRun = {
  readonly id: number;
  readonly name?: string;
  readonly event?: string;
  readonly status?: string;
  readonly conclusion?: string | null;
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  readonly workflow_id?: number;
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  readonly updated_at?: string;
  // biome-ignore lint/style/useNamingConvention: GitHub's REST field.
  readonly head_branch?: string;
};

export type RunStates = {
  // The names of the runs to wait for, such as "Standards".
  readonly pending: ReadonlyArray<string>;
  // The runs that ended without success although no check says so, such as one
  // with an invalid workflow file.
  readonly failed: ReadonlyArray<string>;
};

// Whether a newer run of the same workflow and event counts instead of one that
// didn't succeed. A run that was skipped or cancelled replaces a cancelled run,
// as for checks, but says nothing about what failed.
const isReplaced = (
  ended: WorkflowRun,
  runs: ReadonlyArray<WorkflowRun>,
): boolean =>
  runs.some(
    (other) =>
      other.id > ended.id &&
      other.workflow_id === ended.workflow_id &&
      other.event === ended.event &&
      (ended.conclusion === 'cancelled' ||
        !(other.conclusion === 'skipped' || other.conclusion === 'cancelled')),
  );

export const runStates = (
  context: LandContext,
  repo: Repository,
  head: { readonly sha: string; readonly branch: string },
  rollup: ReadonlyArray<Check>,
): RunStates => {
  const runs = run(context, 'gh', [
    'api',
    `repos/${repo.nameWithOwner}/actions/runs?head_sha=${head.sha}&exclude_pull_requests=true&per_page=${RUNS_PER_PAGE}`,
    '--paginate',
    '--jq',
    '.workflow_runs[] | {id, name, event, status, conclusion, workflow_id, head_branch, updated_at} | tojson',
  ])
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as WorkflowRun)
    .filter(
      (workflowRun) =>
        PR_EVENTS.has(workflowRun.event ?? '') &&
        workflowRun.head_branch === head.branch,
    );
  // The rules in land-check-states.ts already judged the checks of these runs.
  const reported = new Set(
    rollup.filter(isUnsuccessful).map((check) => runIdOf(check.detailsUrl)),
  );
  const settledBefore = Date.now() - secondsToMs(QUIET_SECONDS);
  const pending = new Set<string>();
  const failed = new Set<string>();
  for (const workflowRun of runs) {
    const name = workflowRun.name || 'unnamed workflow';
    const conclusion = workflowRun.conclusion ?? '';
    if (workflowRun.status !== 'completed') {
      pending.add(name);
    } else if (
      !(GREEN.has(conclusion.toUpperCase()) || reported.has(workflowRun.id))
    ) {
      if (timestamp(workflowRun.updated_at) > settledBefore) {
        pending.add(name);
      } else if (!isReplaced(workflowRun, runs)) {
        failed.add(`${name} (${conclusion.replaceAll('_', ' ')})`);
      }
    }
  }
  return { pending: [...pending], failed: [...failed] };
};
