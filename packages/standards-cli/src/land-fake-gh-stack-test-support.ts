// The fake gh's side of GitHub stacks: the stack that holds the pull request
// and GitHub's asynchronous merge, which merges a pull request in a stack.

import { failure, json, nextOf, ok } from './land-fake-gh-graphql-test-support';
import type { Call, FakeGhResult } from './land-fake-gh-test-support';

const SHA_LENGTH = 40;
// The merge commit that the fake's other merges also report.
const MERGE_COMMIT = 'f'.repeat(SHA_LENGTH);

const notFound = (): FakeGhResult => failure('gh: Not Found (HTTP 404)\n');

export const stackNumber = ({ github, saveGithub }: Call): FakeGhResult => {
  const { stack } = github;
  if (stack === null) {
    return ok('');
  }
  if ((stack.joinsAfter ?? 0) > 0) {
    stack.joinsAfter = (stack.joinsAfter ?? 0) - 1;
    saveGithub();
    return ok('');
  }
  return ok(`${stack.number}\n`);
};

// land asks gh's --jq for the members' numbers and whether each is merged.
export const stackMembers = ({ github, saveGithub }: Call): FakeGhResult => {
  if (github.stack === null) {
    return notFound();
  }
  const members = nextOf(github.stack.members);
  saveGithub();
  return json(members);
};

// GitHub's asynchronous merge: a head other than the pull request's fails at
// once, and a merged status merges the pull request.
export const asyncMerge = ({
  args,
  pr,
  github,
  savePr,
  saveGithub,
}: Call): FakeGhResult => {
  const submit = args[2] === 'PUT';
  if (submit) {
    if (!args.includes(`sha=${String(pr.headRefOid)}`)) {
      return {
        stdout: JSON.stringify({
          status: 'failed',
          details: { message: 'Pull request head branch was modified.' },
        }),
        stderr: 'gh: HTTP 400\n',
        status: 1,
      };
    }
    pr.mergeRequested = true;
  }
  if (!(submit || args[1]?.endsWith('/merge-async/u-1'))) {
    return notFound();
  }
  const status =
    (submit ? github.asyncMerge[0] : nextOf(github.asyncMerge)) ?? '';
  if (submit && github.asyncMerge.length > 1) {
    github.asyncMerge.shift();
  }
  saveGithub();
  if (status === 'merged') {
    Object.assign(pr, { state: 'MERGED', mergeCommit: { oid: MERGE_COMMIT } });
  }
  savePr();
  if (status === 'error') {
    return {
      stdout: JSON.stringify({ message: 'Not Found', status: '404' }),
      stderr: 'gh: Not Found (HTTP 404)\n',
      status: 1,
    };
  }
  return json({
    status,
    details:
      status === 'failed'
        ? { message: 'Merge conflict.' }
        : { message: 'Merge request enqueued.', uuid: 'u-1' },
  });
};
