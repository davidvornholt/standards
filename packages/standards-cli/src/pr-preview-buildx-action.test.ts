// The preview build pulls its BuildKit image itself, so that a failing
// Docker Hub mirror falls back to Docker Hub instead of stopping the preview.
// These cases run the pull step against a docker stand-in whose first pulls
// fail.

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp, write } from './cli-test-support';
import {
  ghFixtures,
  PR_PREVIEW_BUILDX_ACTION,
  runStep,
} from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const PIN = /^FROM moby\/buildkit:[^@\s]+@(?<digest>sha256:[0-9a-f]{64})$/mu;
const digest =
  PIN.exec(
    readFileSync(join(dirname(PR_PREVIEW_BUILDX_ACTION), 'Dockerfile'), 'utf8'),
  )?.groups?.digest ?? '';
const MIRROR = `mirror.gcr.io/moby/buildkit@${digest}`;
const DOCKER_HUB = `registry-1.docker.io/moby/buildkit@${digest}`;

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

const pull = (
  failedPulls: number,
  actionPath = dirname(PR_PREVIEW_BUILDX_ACTION),
) => {
  const calls = join(mkTmp('pr-preview-buildx-calls-'), 'calls');
  const run = runStep(
    {
      file: PR_PREVIEW_BUILDX_ACTION,
      step: 'Pull the BuildKit image',
      cwd: mkTmp('pr-preview-buildx-repository-'),
      gh: ghFixtures(),
      env: [
        ['CALLS', calls],
        ['FAILED_PULLS', String(failedPulls)],
        ['GITHUB_ACTION_PATH', actionPath],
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

  it.each([
    'FROM moby/buildkit:buildx-stable-1',
    `FROM other/buildkit:v1@${digest}`,
    `FROM moby/buildkit:v1@${digest}\nFROM moby/buildkit:v2@${digest}`,
  ])('refuses the pin %p before calling Docker', (pin) => {
    const actionPath = mkTmp('pr-preview-buildx-action-');
    write(actionPath, 'Dockerfile', `# A comment\n${pin}\n`);

    const run = pull(0, actionPath);

    expect(run.result.status).toBe(1);
    expect(run.pulls).toEqual([]);
    expect(run.outputs).toEqual({});
  });
});
