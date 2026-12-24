// `standards land`: merge a pull request once the checks on its current head
// pass, squash-merging exactly that head, then delete its local branch. It
// first needs a review-fix report on the head or a reason to skip one. The prs
// skill describes the behavior.

import { cleanUp } from './land-cleanup';
import {
  currentBranch,
  errorMessage,
  ghJson,
  git,
  type LandContext,
  LandError,
  type PullRequest,
  type Repository,
  resolvedPath,
  runVisibly,
  viewPr,
} from './land-context';
import { finishMerge, warnedCleanUp } from './land-finish';
import { postNote, reviewNote, settledNote } from './land-review';
import { mergeInStack, stackOf } from './land-stack';
import { MERGED_ELSEWHERE, waitForChecks } from './land-wait';
import { ciDetector } from './land-workflows';

const TRAILING_SLASHES = /\/+$/u;

// The pull request's head may have moved since land read it, so cleanup
// needs it read again. It is merged, so a failed read is only a warning.
const cleanUpMergedElsewhere = (
  context: LandContext,
  prNumber: number,
  repo: Repository,
  root: string,
): void => {
  context.print(`PR #${prNumber} was merged while land waited.`);
  try {
    const merged = viewPr<PullRequest>(context, String(prNumber), repo);
    warnedCleanUp(context, merged, repo, root);
  } catch (error) {
    context.warn(
      `PR #${prNumber} is merged, but land couldn't read it to clean up: ${errorMessage(error)} Run \`standards land ${prNumber}\` again to clean up.`,
    );
  }
};

export type LandOptions = {
  readonly noWait: boolean;
  // Why the pull request needs no review-fix, or null without --no-review.
  readonly noReview: string | null;
};

export const land = async (
  context: LandContext,
  selector: string | null,
  { noWait, noReview }: LandOptions,
): Promise<void> => {
  const root = resolvedPath(git(context, 'rev-parse', '--show-toplevel'));
  const current = currentBranch(context);
  if (selector === null && current === null) {
    throw new LandError('Detached HEAD: specify a PR number or branch.');
  }
  const repo = ghJson<Repository>(
    context,
    'repo',
    'view',
    '--json',
    'url,nameWithOwner,defaultBranchRef,deleteBranchOnMerge',
  );
  const pr = viewPr<PullRequest>(context, selector ?? current ?? '', repo);
  if (!pr.url.startsWith(`${repo.url.replace(TRAILING_SLASHES, '')}/pull/`)) {
    throw new LandError('The PR belongs to another repository.');
  }
  if (pr.state === 'MERGED') {
    // Running land on a merged pull request only cleans up, so a step that
    // fails fails the command.
    const problems = cleanUp(context, pr, repo, root);
    if (problems.length > 0) {
      throw new LandError(problems.join('\n'));
    }
    return;
  }
  if (pr.state !== 'OPEN') {
    throw new LandError(`PR #${pr.number} is ${pr.state}, not merged.`);
  }
  const stack = stackOf(context, pr.number, repo);
  const review = {
    prNumber: pr.number,
    repo,
    head: pr.headRefOid,
    base: pr.baseRefName,
    noReview,
  };
  const note = reviewNote(context, review);
  const waiting = { ...context, deadline: Date.now() + context.waitMs };
  const settled = await waitForChecks(waiting, {
    prNumber: pr.number,
    repo,
    noWait,
    startedAsDraft: pr.isDraft,
    stack: () => stackOf(waiting, pr.number, repo)?.number ?? null,
    hasCi: ciDetector(waiting, repo, pr),
  });
  if (settled === MERGED_ELSEWHERE) {
    cleanUpMergedElsewhere(context, pr.number, repo, root);
    return;
  }
  // Someone may have pushed while land waited.
  const finalNote = settledNote(context, review, note, settled);
  if (finalNote !== null) {
    postNote(context, review, finalNote);
  }
  // Someone may also have changed the stack while land waited, and GitHub
  // would merge a pull request now below this one with it.
  const finalStack = stack === null ? null : stackOf(context, pr.number, repo);
  // gh reports progress itself, so its output stays on the terminal.
  const accepted =
    finalStack === null
      ? runVisibly(context, 'gh', [
          'pr',
          'merge',
          String(pr.number),
          '--repo',
          repo.url,
          '--squash',
          '--match-head-commit',
          settled.head,
        ])
      : await mergeInStack(
          context,
          { prNumber: pr.number, repo, head: settled.head },
          finalStack,
        );
  await finishMerge(context, { prNumber: pr.number, repo, accepted }, root);
};
