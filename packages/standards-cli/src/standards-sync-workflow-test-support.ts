import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import {
  runProcess,
  type RunResult,
  write,
  yamlRunScript,
} from './cli-test-support';
import { ACTUAL_UPSTREAM } from './repository-test-support';

const MODE = 0o755;
const WORKFLOW = join(ACTUAL_UPSTREAM, '.github/workflows/standards-sync.yml');
export const SYNC_BRANCH = 'standards-sync/update';
export const RECONCILE_STEP = 'Reconcile sync pull requests';
export const DESCRIBE_STEP = 'Describe sync pull request';
export const PR_BODY_FILE = 'standards-sync-pr-body.md';
// `fakeGitHub` seeds the description so the reconcile step runs on its own.
export const FIXTURE_BODY = 'fixture body';

export type FakePullRequest = {
  readonly number: number;
  readonly headRefName: string;
  readonly isCrossRepository: boolean;
};

// Callers pass the complete child-process environment, including the
// inherited one, so this module never reads process state.
export const runSyncStep = (
  cwd: string,
  name: string,
  environment: Readonly<Record<string, string | undefined>>,
): RunResult =>
  runProcess(
    'bash',
    cwd,
    [
      '-euo',
      'pipefail',
      '-c',
      yamlRunScript(WORKFLOW, name).replace(
        ['$', '{{ steps.sync-branch.outputs.branch }}'].join(''),
        SYNC_BRANCH,
      ),
    ],
    environment,
  );

// Open pull requests live in a JSON file. `pr list` applies the caller's
// `--jq` filter with real jq, `pr create` opens the reusable branch's PR with
// the next number and records its description, `pr edit` records the new
// description, `pr close` removes a PR and records its comment, and `api`
// records its path and prints the fixture comparison.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
state=$PR_STATE
[ -f "$state" ] || echo '[]' > "$state"
update() { jq "$@" "$state" > "$state.next"; mv "$state.next" "$state"; }
case "$1 $2" in
  'pr list')
    while [ "$1" != --jq ]; do shift; done
    jq -c "$2" "$state"
    ;;
  'pr create')
    if [ "$FAIL_CREATE" = true ] || [ "$4" != ${SYNC_BRANCH} ] || [ "$7" != --body-file ]; then exit 1; fi
    number=$(jq '[.[].number, 6] | max + 1' "$state")
    update --argjson number "$number" '. + [{number: $number, headRefName: "${SYNC_BRANCH}", isCrossRepository: false}]'
    echo created >> "$PR_CREATIONS"
    printf 'create %s\\n' "$(cat "$8")" >> "$PR_BODIES"
    echo "https://github.com/owner/repo/pull/$number"
    ;;
  'pr edit')
    if [ "$4" != --body-file ]; then exit 1; fi
    printf 'edit %s %s\\n' "$3" "$(cat "$5")" >> "$PR_BODIES"
    ;;
  'pr close')
    if [ "$FAIL_CLOSE" = true ]; then exit 1; fi
    update --argjson number "$3" 'map(select(.number != $number))'
    printf '%s %s\\n' "$3" "$5" >> "$PR_CLOSURES"
    ;;
  'api '*)
    echo "$2" >> "$API_CALLS"
    if [ "$FAIL_COMPARE" = true ]; then exit 1; fi
    cat "$COMPARE_RESPONSE"
    ;;
  *) exit 1 ;;
esac
`;

export const fakeGitHub = (
  root: string,
  inheritedPath: string,
): Record<string, string> => {
  write(root, 'bin/gh', FAKE_GH);
  chmodSync(join(root, 'bin/gh'), MODE);
  write(root, PR_BODY_FILE, FIXTURE_BODY);
  return Object.fromEntries([
    ['GH_TOKEN', 'pr-fixture'],
    ['PATH', `${join(root, 'bin')}:${inheritedPath}`],
    ['PR_STATE', join(root, 'pr-state')],
    ['PR_CREATIONS', join(root, 'pr-creations')],
    ['PR_CLOSURES', join(root, 'pr-closures')],
    ['PR_BODIES', join(root, 'pr-bodies')],
    ['API_CALLS', join(root, 'api-calls')],
    ['COMPARE_RESPONSE', join(root, 'compare.json')],
    ['RUNNER_TEMP', root],
    ['GITHUB_OUTPUT', join(root, 'github-output')],
    ['FAIL_CREATE', 'false'],
    ['FAIL_CLOSE', 'false'],
    ['FAIL_COMPARE', 'false'],
  ]);
};
