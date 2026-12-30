// Waiting until GitHub may merge a pull request's current head and its checks
// have passed. Marks a draft ready at the start and updates a branch that is
// behind.

import { checkStates } from './land-check-states';
import {
  type Check,
  type CheckStates,
  staleRuns,
  workflowRuns,
} from './land-checks';
import {
  durationText,
  isCommandTimeout,
  type LandContext,
  LandError,
  pollDelay,
  QUIET_SECONDS,
  type Repository,
  run,
  secondsToMs,
  shortSha,
  timestamp,
  viewPr,
} from './land-context';
import { requiredChecks } from './land-required-checks';
import { runStates } from './land-runs';

const POLL_FIELDS =
  'state,isDraft,headRefOid,headRefName,baseRefName,mergeStateStatus,statusCheckRollup,updatedAt,labels';

// Agents leave an item with this label alone unless the maintainer asks for
// it. land refuses such a pull request until someone removes the label.
const HOLD_LABEL = 'not-for-agents';

type PolledPr = {
  readonly state: string;
  readonly isDraft: boolean;
  readonly headRefOid: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly mergeStateStatus: string;
  readonly statusCheckRollup: ReadonlyArray<Check> | null;
  readonly updatedAt: string;
  readonly labels: ReadonlyArray<{ readonly name: string }>;
};

export type WaitRequest = {
  readonly prNumber: number;
  readonly repo: Repository;
  readonly noWait: boolean;
  // Whether the pull request was a draft when land read it first.
  readonly startedAsDraft: boolean;
  // Looks up the GitHub stack that holds the pull request now, or null.
  readonly stack: () => number | null;
  readonly hasCi: (head: string, base: string) => boolean;
};

type WaitState = {
  shown: { readonly head: string; readonly waiting: string } | null;
  last: Poll | null;
  // Whether land may still mark a draft ready: only on the first poll, and
  // only when the pull request started as one.
  mayMarkReady: boolean;
  readonly again: Map<number, boolean>;
  readonly workflows: Map<number, string>;
  readonly deadline: number;
  // How often land updated the branch with its base.
  updates: number;
};

// The head that may merge, and how often land updated the branch on the way.
export type SettledHead = {
  readonly head: string;
  readonly updates: number;
};

// Someone else merged the pull request while land waited.
export const MERGED_ELSEWHERE = 'merged elsewhere';

export type WaitOutcome = SettledHead | typeof MERGED_ELSEWHERE;

type Poll = {
  readonly head: string;
  readonly base: string;
  readonly status: string;
  readonly isDraft: boolean;
  readonly quiet: boolean;
  readonly checks: CheckStates;
  // The checks the base branch requires that haven't reported on the head.
  // Only a blocked pull request whose checks have settled looks them up.
  readonly missing: ReadonlyArray<string>;
};

const readPoll = (
  context: LandContext,
  request: WaitRequest,
  state: WaitState,
): Poll | typeof MERGED_ELSEWHERE => {
  const { prNumber, repo } = request;
  const pr = viewPr<PolledPr>(context, String(prNumber), repo, POLL_FIELDS);
  if (pr.state === 'MERGED') {
    return MERGED_ELSEWHERE;
  }
  if (pr.state !== 'OPEN') {
    throw new LandError(
      `PR #${prNumber} became ${pr.state} while land waited.`,
    );
  }
  if (pr.labels.some((label) => label.name === HOLD_LABEL)) {
    throw new LandError(
      `PR #${prNumber} has the ${HOLD_LABEL} label. Land it only when the maintainer asks you to, after removing the label.`,
    );
  }
  const head = pr.headRefOid;
  const quiet =
    Date.now() - timestamp(pr.updatedAt) >= secondsToMs(QUIET_SECONDS);
  const rollup = pr.statusCheckRollup ?? [];
  const polled = { prNumber, repo, head };
  const rolledUp = checkStates(rollup, {
    quiet,
    staleIds: staleRuns(context, polled, rollup, state.again),
    workflows: workflowRuns(context, polled, rollup, state.workflows),
  });
  // Only checks that look settled need the runs, so most polls skip them.
  const runs =
    !request.noWait &&
    quiet &&
    rolledUp.pending.length === 0 &&
    rolledUp.failed.length === 0
      ? runStates(context, repo, { sha: head, branch: pr.headRefName }, rollup)
      : { pending: [], failed: [] };
  const checks = {
    ...rolledUp,
    pending: [...rolledUp.pending, ...runs.pending],
    failed: [...rolledUp.failed, ...runs.failed],
  };
  const settledBlocked =
    pr.mergeStateStatus === 'BLOCKED' &&
    !request.noWait &&
    quiet &&
    checks.pending.length === 0 &&
    checks.failed.length === 0;
  const missing = settledBlocked
    ? [...requiredChecks(context, repo, pr.baseRefName)].filter(
        (name) => !checks.passed.includes(name),
      )
    : [];
  return {
    head,
    base: pr.baseRefName,
    status: pr.mergeStateStatus,
    isDraft: pr.isDraft,
    quiet,
    checks,
    missing,
  };
};

// Whether a mergeable pull request may merge now.
const mayMerge = (request: WaitRequest, poll: Poll): boolean => {
  const { passed, pending, stale, unresolved } = poll.checks;
  const settled = poll.quiet && pending.length === 0;
  // Not even --no-wait merges on a stale skipped check, because no CI ran
  // for it, or on a failure that a newer run hasn't replaced yet.
  return (
    (request.noWait && stale.length === 0 && unresolved.length === 0) ||
    (settled && passed.length > 0) ||
    // A pull request without CI has no checks to wait for.
    (pending.length === 0 && !request.hasCi(poll.head, poll.base))
  );
};

// Throws when GitHub blocks the merge for a reason other than checks, which
// waiting can't resolve.
const checkBlocked = (request: WaitRequest, poll: Poll): void => {
  const { checks } = poll;
  const settled =
    poll.quiet && checks.pending.length === 0 && poll.missing.length === 0;
  if (!settled) {
    return;
  }
  const { prNumber } = request;
  const fix = 'Resolve its review threads or get the required review.';
  if (checks.passed.length > 0) {
    throw new LandError(
      `GitHub blocks merging PR #${prNumber} although its checks passed. ${fix}`,
    );
  }
  // With workflows, checks may still appear.
  if (!request.hasCi(poll.head, poll.base)) {
    throw new LandError(
      `GitHub blocks merging PR #${prNumber} for a reason other than checks, because no workflow checks it. ${fix}`,
    );
  }
};

// Whether the head lacks commits of its base branch. GitHub reports that as
// BEHIND only where the base branch requires up-to-date branches, which
// private repositories on the free plan can't set, so a stale head shows as
// CLEAN there. A failed lookup throws rather than merging unchecked.
const lacksBase = (
  context: LandContext,
  { repo }: WaitRequest,
  poll: Poll,
): boolean => {
  const { stdout } = run(context, 'gh', [
    'api',
    `repos/${repo.nameWithOwner}/compare/${poll.base}...${poll.head}`,
    '--jq',
    '.behind_by',
  ]);
  return Number(stdout.trim()) > 0;
};

const updateBranch = (
  context: LandContext,
  request: WaitRequest,
  state: WaitState,
): void => {
  const { prNumber } = request;
  // Someone may have added the pull request to a stack while land waited.
  const stack = request.stack();
  if (stack !== null) {
    // GitHub merges a stack only while its history is linear, so a merge
    // commit would make it refuse the merge after a full CI run.
    throw new LandError(
      `PR #${prNumber} lacks commits of its base branch, and it is in GitHub stack ${stack}, which a merge commit would break. Run \`gh stack checkout ${stack}\`, \`gh stack rebase\` and \`gh stack push\`, or use "Rebase stack" on the pull request's page, then run land again.`,
    );
  }
  // A merge commit keeps the old head in the new one's history.
  state.updates += 1;
  run(context, 'gh', [
    'pr',
    'update-branch',
    String(request.prNumber),
    '--repo',
    request.repo.url,
  ]);
};

// Acts on one poll and returns whether the head may merge now.
const advance = (
  context: LandContext,
  request: WaitRequest,
  poll: Poll,
  state: WaitState,
): boolean => {
  const { prNumber, repo, noWait } = request;
  const { checks, status } = poll;
  if (checks.failed.length > 0) {
    throw new LandError(
      `Not merging PR #${prNumber}: ${checks.failed.join(', ')} failed on ${shortSha(poll.head)}.`,
    );
  }
  if (status === 'DIRTY') {
    throw new LandError(`PR #${prNumber} has merge conflicts.`);
  }
  const { mayMarkReady } = state;
  state.mayMarkReady = false;
  if (poll.isDraft && !mayMarkReady) {
    // The prs skill converts a pull request back to a draft before pushing
    // more work, so the draft says its author isn't done.
    throw new LandError(
      `Not merging PR #${prNumber}: it was converted to a draft while land waited.`,
    );
  }
  if (poll.isDraft) {
    run(context, 'gh', ['pr', 'ready', String(prNumber), '--repo', repo.url]);
  } else if (status === 'BEHIND') {
    updateBranch(context, request, state);
  } else if (status === 'CLEAN' || status === 'UNSTABLE') {
    if (!mayMerge(request, poll)) {
      return false;
    }
    if (!lacksBase(context, request, poll)) {
      return true;
    }
    updateBranch(context, request, state);
  } else if (status === 'BLOCKED' && noWait) {
    throw new LandError(
      `GitHub requires checks or reviews that PR #${prNumber} still lacks, so --no-wait can't skip them.`,
    );
  } else if (status === 'BLOCKED') {
    checkBlocked(request, poll);
  }
  return false;
};

const waitingFor = (poll: Poll): string => {
  if (poll.checks.pending.length > 0) {
    // A failure that a newer run may replace shares its name with the
    // replacement.
    return [...new Set(poll.checks.pending)].join(', ');
  }
  if (!poll.quiet) {
    return 'checks that a recent update may start';
  }
  if (poll.missing.length > 0) {
    return poll.missing.join(', ');
  }
  return poll.checks.passed.length > 0 ? `GitHub (${poll.status})` : 'checks';
};

const timeoutError = (
  context: LandContext,
  prNumber: number,
  { last }: WaitState,
): LandError => {
  const within = `within ${durationText(context.waitMs)}`;
  if (last !== null && waitingFor(last) === 'checks') {
    // --no-wait refuses a blocked pull request. The command keeps its other
    // options, such as --no-review and its reason.
    const advice =
      last.status === 'BLOCKED'
        ? ''
        : " If none of the repository's workflows reports on this pull request, run the same `standards land` command again with --no-wait.";
    return new LandError(
      `No checks appeared on PR #${prNumber} ${within}.${advice}`,
    );
  }
  const notReady = `PR #${prNumber} wasn't ready to merge ${within}`;
  if (last !== null && last.missing.length > 0) {
    return new LandError(
      `${notReady}: its base branch requires ${last.missing.join(', ')}, which didn't report on ${shortSha(last.head)}.`,
    );
  }
  const stale = last?.checks.stale ?? [];
  if (stale.length > 0) {
    return new LandError(
      `${notReady}: ${stale.join(', ')} ` +
        "skipped while it was a draft and didn't run again after it was marked ready.",
    );
  }
  return new LandError(`${notReady}.`);
};

// Reads one poll and acts on it. A git or gh call that the deadline stopped
// ends the wait like the deadline itself.
const pollOnce = (
  context: LandContext,
  request: WaitRequest,
  state: WaitState,
):
  | { readonly poll: Poll; readonly ready: boolean }
  | typeof MERGED_ELSEWHERE => {
  try {
    const poll = readPoll(context, request, state);
    if (poll === MERGED_ELSEWHERE) {
      return poll;
    }
    state.last = poll;
    return { poll, ready: advance(context, request, poll, state) };
  } catch (error) {
    if (isCommandTimeout(error) && Date.now() >= state.deadline) {
      throw timeoutError(context, request.prNumber, state);
    }
    throw error;
  }
};

const pollUntilReady = async (
  context: LandContext,
  request: WaitRequest,
  state: WaitState,
): Promise<WaitOutcome> => {
  if (Date.now() >= state.deadline) {
    throw timeoutError(context, request.prNumber, state);
  }
  const polled = pollOnce(context, request, state);
  if (polled === MERGED_ELSEWHERE) {
    return polled;
  }
  const { poll, ready } = polled;
  if (ready) {
    return { head: poll.head, updates: state.updates };
  }
  const waiting = waitingFor(poll);
  if (state.shown?.head !== poll.head || state.shown.waiting !== waiting) {
    context.print(`Waiting for ${waiting} on ${shortSha(poll.head)}.`);
    state.shown = { head: poll.head, waiting };
  }
  await pollDelay(context);
  return pollUntilReady(context, request, state);
};

// Returns the head commit once GitHub may merge it and its checks have
// passed, or MERGED_ELSEWHERE when someone else merged it first.
export const waitForChecks = (
  context: LandContext,
  request: WaitRequest,
): Promise<WaitOutcome> =>
  pollUntilReady(context, request, {
    shown: null,
    last: null,
    mayMarkReady: request.startedAsDraft,
    again: new Map(),
    workflows: new Map(),
    deadline: context.deadline ?? Date.now() + context.waitMs,
    updates: 0,
  });
