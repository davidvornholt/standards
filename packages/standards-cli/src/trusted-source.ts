// GitHub serves a commit of a fork's pull request through the upstream URL
// too, so a ref that a consumer repository controls could name a stranger's
// files, including the synced script that runs the CLI. Only someone who can
// push to upstream can create its branches and tags, so a sync takes a branch,
// a tag, or a commit that one of them contains. standards.sh and the Standards
// workflows apply the same rule in shell before they run a CLI.

import { execFileSync } from 'node:child_process';

const FULL_SHA = /^[0-9a-f]{40}$/u;
const TAG_PREFIX = /^refs\/tags\//u;
const BRANCH_PREFIX = /^refs\/heads\//u;

const git = (dir: string, args: ReadonlyArray<string>): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], {
    encoding: 'utf8',
    // A failed command's error then carries Git's own diagnosis.
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const succeeds = (dir: string, args: ReadonlyArray<string>): boolean => {
  try {
    git(dir, args);
    return true;
  } catch {
    return false;
  }
};

// The commit that `ref` names among the fetched branches and tags, preferring
// a tag to a branch of the same name as Git's own lookup does.
const resolveTrusted = (dir: string, ref: string): string | undefined => {
  if (FULL_SHA.test(ref)) {
    try {
      const containing = git(dir, [
        'for-each-ref',
        '--count=1',
        '--contains',
        ref,
        'refs/trusted',
      ]);
      return containing === '' ? undefined : ref;
    } catch {
      // Git can't find the commit. A Git that fetches it on demand gets here
      // with an empty answer instead.
      return undefined;
    }
  }
  const candidates = [
    `refs/trusted/tags/${ref.replace(TAG_PREFIX, '')}`,
    `refs/trusted/heads/${ref.replace(BRANCH_PREFIX, '')}`,
  ];
  const found = candidates.find((name) =>
    succeeds(dir, ['show-ref', '--verify', '--quiet', name]),
  );
  return found === undefined
    ? undefined
    : git(dir, ['rev-parse', '--verify', `${found}^{commit}`]);
};

export class UntrustedRefError extends Error {}

// Fetches `ref` of `url` into the empty repository `dir` and checks it out.
// Returns the commit, or throws when the ref is missing or no branch or tag
// of the remote contains it.
export const checkoutTrustedRef = (
  dir: string,
  url: string,
  ref: string,
): string => {
  git(dir, ['init', '--quiet']);
  git(dir, ['remote', 'add', 'origin', url]);
  // History without file contents; the checkout then fetches the files of
  // the one commit.
  git(dir, [
    'fetch',
    '--quiet',
    '--filter=blob:none',
    '--no-tags',
    'origin',
    '+refs/heads/*:refs/trusted/heads/*',
    '+refs/tags/*:refs/trusted/tags/*',
  ]);
  const commit = resolveTrusted(dir, ref);
  if (commit === undefined) {
    throw new UntrustedRefError(ref);
  }
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-C',
      dir,
      'checkout',
      '--quiet',
      '--detach',
      commit,
    ],
    { stdio: 'ignore' },
  );
  return commit;
};
