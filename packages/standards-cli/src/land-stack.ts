// Landing a pull request that GitHub tracks in a stack. GitHub refuses
// `gh pr merge` for one and merges it only through its asynchronous merge API,
// which also merges every open pull request below it. land checks only the
// pull request it lands, so it merges one only from the bottom of its stack.

import {
  errorMessage,
  type LandContext,
  LandError,
  pollDelay,
  type Repository,
  run,
} from './land-context';

// An asynchronous merge usually finishes within seconds.
const MERGE_POLL_MS = 2000;
const MERGE_WAIT_MS = 300_000;

export type Stack = {
  // The stack's number, as GitHub's stack page and `gh stack` show it.
  readonly number: number;
  // The unmerged pull requests above the one land lands, bottom first.
  readonly above: ReadonlyArray<number>;
};

type StackMember = { readonly number: number; readonly merged: boolean };

const prList = (numbers: ReadonlyArray<number>): string =>
  numbers.map((number) => `#${number}`).join(', ');

// The stack that holds the pull request, or null when it is in none. Throws
// when an unmerged pull request sits below it.
export const stackOf = (
  context: LandContext,
  prNumber: number,
  repo: Repository,
): Stack | null => {
  const { stdout } = run(context, 'gh', [
    'api',
    `repos/${repo.nameWithOwner}/pulls/${prNumber}`,
    '--jq',
    '.stack.number // empty',
  ]);
  if (stdout.trim() === '') {
    return null;
  }
  const number = Number(stdout.trim());
  const members = JSON.parse(
    run(context, 'gh', [
      'api',
      `repos/${repo.nameWithOwner}/stacks/${number}`,
      '--jq',
      '[.pull_requests[] | {number, merged: (.merged_at != null)}]',
    ]).stdout,
  ) as ReadonlyArray<StackMember>;
  const at = members.findIndex((member) => member.number === prNumber);
  if (at === -1) {
    throw new LandError(
      `GitHub names stack ${number} for PR #${prNumber}, but the stack doesn't list it.`,
    );
  }
  const unmerged = (part: ReadonlyArray<StackMember>): Array<number> =>
    part.filter((member) => !member.merged).map((member) => member.number);
  const below = unmerged(members.slice(0, at));
  if (below.length > 0) {
    throw new LandError(
      `PR #${prNumber} is in GitHub stack ${number} above unmerged ${prList(below)}, and GitHub would merge those with it. Land them first.`,
    );
  }
  return { number, above: unmerged(members.slice(at + 1)) };
};

type MergeResult = {
  readonly status?: string;
  readonly details?: { readonly message?: string; readonly uuid?: string };
};

// gh prints the response body also for an error status, such as GitHub's
// refusal of a head that moved.
const parsed = (stdout: string): MergeResult | null => {
  try {
    return JSON.parse(stdout) as MergeResult;
  } catch {
    return null;
  }
};

// Waits for a pending merge to end. A merge still pending at the deadline,
// or one whose lookup fails, counts as accepted, so finishMerge reads the pull
// request back to see where it stands.
const poll = async (
  context: LandContext,
  status: string,
): Promise<MergeResult> => {
  await pollDelay(context);
  if (context.deadline !== null && Date.now() >= context.deadline) {
    return { status: 'pending' };
  }
  try {
    const lookup = run(context, 'gh', ['api', status], false);
    const result = lookup.status === 0 ? parsed(lookup.stdout) : null;
    if (result === null) {
      context.warn(
        `Cannot read the state of the merge: ${lookup.stderr.trim() || 'no answer'}`,
      );
      return { status: 'pending' };
    }
    return result.status === 'pending' ? poll(context, status) : result;
  } catch (error) {
    context.warn(`Cannot read the state of the merge: ${errorMessage(error)}`);
    return { status: 'pending' };
  }
};

// Squash-merges exactly head through GitHub's asynchronous merge API and
// reports whether GitHub accepted the merge, like `gh pr merge` does.
export const mergeInStack = async (
  context: LandContext,
  {
    prNumber,
    repo,
    head,
  }: {
    readonly prNumber: number;
    readonly repo: Repository;
    readonly head: string;
  },
  stack: Stack,
): Promise<boolean> => {
  const path = `repos/${repo.nameWithOwner}/pulls/${prNumber}/merge-async`;
  context.print(
    `Merging PR #${prNumber} from the bottom of GitHub stack ${stack.number}.`,
  );
  const request = run(
    context,
    'gh',
    [
      'api',
      '-X',
      'PUT',
      path,
      '-f',
      'merge_method=squash',
      '-f',
      `sha=${head}`,
    ],
    false,
  );
  const submitted = parsed(request.stdout);
  const uuid = submitted?.details?.uuid;
  const result =
    submitted?.status === 'pending' && uuid !== undefined
      ? await poll(
          {
            ...context,
            pollDelayMs: Math.min(context.pollDelayMs, MERGE_POLL_MS),
            deadline: Date.now() + MERGE_WAIT_MS,
          },
          `${path}/${uuid}`,
        )
      : submitted;
  const status = result?.status;
  if (status === 'merged' || status === 'enqueued' || status === 'pending') {
    if (stack.above.length > 0) {
      context.print(
        `GitHub rebases ${prList(stack.above)} onto the new base, so fetch their branches before you change them.`,
      );
    }
    return true;
  }
  context.warn(
    `GitHub didn't merge PR #${prNumber}: ${result?.details?.message ?? (request.stderr.trim() || 'no answer')}`,
  );
  return false;
};
