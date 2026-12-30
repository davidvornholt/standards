// The preview build pulls its BuildKit image itself, so that a failing
// Docker Hub mirror falls back to Docker Hub instead of stopping the preview.
// These cases run the pull step against a docker stand-in whose first pulls
// fail, with the pin served from the merge commit by a GitHub API stand-in.

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  ghFixtures,
  PR_PREVIEW_BUILD,
  runStep,
} from './pr-preview-test-support';
import { ACTUAL_UPSTREAM } from './repository-test-support';

afterEach(cleanupTmpDirs);

const PIN_FILE = '.github/pr-preview-buildkit/Dockerfile';
const PIN_TEXT = readFileSync(join(ACTUAL_UPSTREAM, PIN_FILE), 'utf8');
const PIN = /^FROM moby\/buildkit:[^@\s]+@(?<digest>sha256:[0-9a-f]{64})$/mu;
const digest = PIN.exec(PIN_TEXT)?.groups?.digest ?? '';
const MIRROR = `mirror.gcr.io/moby/buildkit@${digest}`;
const DOCKER_HUB = `registry-1.docker.io/moby/buildkit@${digest}`;
const REPOSITORY = 'owner/app';
const MERGE_SHA = 'd'.repeat(40);

// Logs each call and fails the first $FAILED_PULLS pulls the way the mirror
// did when it lacked a layer.
const DOCKER = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >>"$CALLS"
case "$1 \${2-}" in
  'context show') echo default; exit 0 ;;
  pull\\ *) ;;
  *) exit 2 ;;
esac
pulls=$(grep -c '^pull ' "$CALLS")
if [ "$pulls" -le "$FAILED_PULLS" ]; then
  echo 'unknown blob' >&2
  exit 1
fi
`;
// Checks the bound on each pull and runs it.
const TIMEOUT = `#!/usr/bin/env bash
set -euo pipefail
[ "$1 $2 $3" = '--signal=TERM --kill-after=10s 2m' ]
shift 3
exec "$@"
`;
const SLEEP = '#!/usr/bin/env bash\nexit 0\n';

// Runs the pull step with the given pin at the merge commit, or with none.
const pull = (failedPulls: number, pin: string | null = PIN_TEXT) => {
  const calls = join(mkTmp('pr-preview-buildkit-calls-'), 'calls');
  const gh = ghFixtures();
  if (pin !== null) {
    gh.set(`repos/${REPOSITORY}/contents/${PIN_FILE}?ref=${MERGE_SHA}`, {
      content: Buffer.from(pin).toString('base64'),
    });
  }
  const run = runStep(
    {
      file: PR_PREVIEW_BUILD,
      step: 'Pull the BuildKit image',
      cwd: mkTmp('pr-preview-buildkit-repository-'),
      gh,
      env: [
        ['CALLS', calls],
        ['FAILED_PULLS', String(failedPulls)],
        ['MERGE_SHA', MERGE_SHA],
        ['REPOSITORY', REPOSITORY],
      ],
      tools: [
        ['docker', DOCKER],
        ['timeout', TIMEOUT],
        ['sleep', SLEEP],
      ],
    },
    process.env,
  );
  const pulls = existsSync(calls)
    ? readFileSync(calls, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('pull '))
        .map((line) => line.slice('pull '.length))
    : [];
  return { ...run, pulls };
};

describe('pr-preview BuildKit image', () => {
  it('pins a digest', () => {
    expect(digest).not.toBe('');
  });

  it.each<[string, number, Array<string>]>([
    ['the mirror serves it', 0, [MIRROR]],
    ['the mirror serves it on the second attempt', 1, [MIRROR, MIRROR]],
    ['the mirror fails twice', 2, [MIRROR, MIRROR, DOCKER_HUB]],
    [
      'Docker Hub serves it on the second attempt',
      3,
      [MIRROR, MIRROR, DOCKER_HUB, DOCKER_HUB],
    ],
  ])('sets up Buildx with the image when %s', (_case, failedPulls, pulls) => {
    const run = pull(failedPulls);

    expect(run.result.status).toBe(0);
    expect(run.pulls).toEqual(pulls);
    expect(run.outputs).toEqual({
      image: pulls.at(-1) ?? '',
      endpoint: 'default',
    });
  });

  it('fails after two attempts at each registry', () => {
    const run = pull(4);

    expect(run.result.status).toBe(1);
    expect(run.pulls).toEqual([MIRROR, MIRROR, DOCKER_HUB, DOCKER_HUB]);
    expect(run.outputs).toEqual({});
    expect(run.result.stdout).toContain(
      `::error::Neither mirror.gcr.io nor registry-1.docker.io served moby/buildkit@${digest}`,
    );
  });

  it.each<[string, string | null]>([
    ['a missing pin', null],
    ['a moving tag', 'FROM moby/buildkit:buildx-stable-1\n'],
    ['another image', `FROM other/buildkit:v1@${digest}\n`],
    [
      'two images',
      `FROM moby/buildkit:v1@${digest}\nFROM moby/buildkit:v2@${digest}\n`,
    ],
  ])('refuses %s before calling Docker', (_case, pin) => {
    const run = pull(0, pin);

    expect(run.result.status).not.toBe(0);
    expect(run.pulls).toEqual([]);
    expect(run.outputs).toEqual({});
  });
});
