import { describe, expect, it } from 'bun:test';
import {
  assertSecuritySensitiveSteps,
  clientIdOutput,
  expression,
  mergeToken,
  namedStep,
  parsedWorkflow,
  privateKeyOutput,
  prToken,
  syncName,
  type TokenConsumerContracts,
  workflowSource,
  writerToken,
} from './standards-sync-broker-workflow-contract';

const compactExpression = (value: string): string =>
  ['$', '{{', value, '}}'].join('');
const writerTokenName = ['BRANCH', 'WRITER', 'TOKEN'].join('_');
const prTokenName = ['GH', 'TOKEN'].join('_');
const consumerContracts: TokenConsumerContracts = {
  writer: {
    name: 'Commit and push mirror changes',
    id: 'sync-branch',
    if: "steps.mirror.outputs.changed == 'true'",
    env: {
      [writerTokenName]: writerToken,
      [['EXPECTED', 'SYNC', 'HEAD'].join('_')]: expression(
        'steps.sync-base.outputs.previous',
      ),
    },
    run: `git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgsign=false "$@"; }
branch=standards-sync/update
git config --local credential.helper "!f() { echo username=x-access-token; echo \\"password=\\$BRANCH_WRITER_TOKEN\\"; }; f"
trap 'git config --unset credential.helper' EXIT
git add -A
if ! git diff --cached --quiet; then
  git commit -m "chore: sync standards from upstream"
fi
git push --force-with-lease="refs/heads/$branch:$EXPECTED_SYNC_HEAD" --set-upstream origin "$branch"
{
  echo "branch=$branch"
  echo "head=$(git rev-parse HEAD)"
} >> "$GITHUB_OUTPUT"
`,
  },
  pullRequest: {
    name: 'Reconcile sync pull requests',
    id: 'reconcile',
    env: {
      [prTokenName]: prToken,
      [['MIRROR', 'CHANGED'].join('_')]: expression(
        'steps.mirror.outputs.changed',
      ),
    },
    run: `open=$(gh pr list --state open --limit 1000 --json number,headRefName,isCrossRepository --jq '[.[] | select((.isCrossRepository | not) and (.headRefName | startswith("standards-sync/")))]')
current=
created=false
if [ "$MIRROR_CHANGED" = true ]; then
  current=$(jq -r '[.[] | select(.headRefName == "standards-sync/update")][0].number // empty' <<<"$open")
  if [ -n "$current" ]; then
    gh pr edit "$current" --body-file "$RUNNER_TEMP/standards-sync-pr-body.md"
    echo "Updated existing standards sync PR #$current"
  else
    url=$(gh pr create \\
      --head "${expression('steps.sync-branch.outputs.branch')}" \\
      --title "chore: sync standards from upstream" \\
      --body-file "$RUNNER_TEMP/standards-sync-pr-body.md")
    current=\${url##*/}
    created=true
  fi
  comment="Superseded by #$current, the current standards sync pull request."
else
  comment="Closed because the base branch already matches the upstream standards."
fi
superseded=$(jq -r --arg current "$current" '.[] | select((.number | tostring) != $current) | .number' <<<"$open")
for number in $superseded; do
  gh pr close "$number" --comment "$comment"
  echo "Closed superseded standards sync PR #$number"
done
{
  echo "number=$current"
  echo "created=$created"
} >> "$GITHUB_OUTPUT"
`,
  },
  autoMerge: {
    name: 'Enable sync pull request auto-merge',
    if: "steps.mirror.outputs.changed == 'true'",
    env: {
      [prTokenName]: mergeToken,
      [['APP', 'SLUG'].join('_')]: expression(
        'steps.merge-token.outputs.app-slug',
      ),
      // biome-ignore lint/style/useNamingConvention: workflow environment names are upper case.
      REPOSITORY: expression('github.repository'),
      [['BASE', 'REF'].join('_')]: expression('github.ref_name'),
      [['PR', 'NUMBER'].join('_')]: expression(
        'steps.reconcile.outputs.number',
      ),
      [['PR', 'CREATED'].join('_')]: expression(
        'steps.reconcile.outputs.created',
      ),
      [['SYNC', 'HEAD'].join('_')]: expression(
        'steps.sync-branch.outputs.head',
      ),
      [['SYNC', 'MANUAL'].join('_')]: expression(
        'steps.sync-base.outputs.manual',
      ),
    },
    run: `set -euo pipefail
if [[ ! "$PR_NUMBER" =~ ^[0-9]+$ ]]; then
  echo "::error::Reconcile sync pull requests reported no current pull request"
  exit 1
fi
if [ "$SYNC_MANUAL" = true ]; then
  enabled_by=$(gh pr view "$PR_NUMBER" --json autoMergeRequest --jq '.autoMergeRequest.enabledBy.login // ""')
  # gh names an App app/<slug> here.
  if [ "$enabled_by" = "app/$APP_SLUG" ]; then
    gh pr merge "$PR_NUMBER" --disable-auto
    echo "Turned auto-merge off for standards sync PR #$PR_NUMBER"
  else
    echo "Standards sync PR #$PR_NUMBER has commits the sync bot did not write, so the App leaves its auto-merge as it is."
  fi
elif [ "$PR_CREATED" = true ]; then
  # gh merges a pull request that nothing holds at once, so auto-merge
  # starts only where an active rule on the base branch requires
  # \`check\`.
  # shellcheck disable=SC2016 # GraphQL variables in the query are literal on purpose.
  allowed=$(gh api graphql -f owner="\${REPOSITORY%/*}" -f name="\${REPOSITORY#*/}" \\
    -f query='query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { autoMergeAllowed } }' \\
    --jq '.data.repository.autoMergeAllowed')
  if [ "$allowed" != true ]; then
    echo "This repository doesn't allow auto-merge, so standards sync PR #$PR_NUMBER stays manual."
    exit 0
  fi
  # A plan without rulesets refuses this read with a 403, even where
  # the repository still allows auto-merge. Any other failure stops here.
  if ! required=$(gh api "repos/$REPOSITORY/rules/branches/$BASE_REF" --paginate \\
    --jq '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context' 2>&1); then
    grep -qF 'Upgrade to GitHub Pro' <<<"$required" || { echo "$required" >&2; exit 1; }
    # A refused read proves nothing, whatever an earlier page listed.
    required=''
  fi
  if grep -qx check <<<"$required"; then
    gh pr merge "$PR_NUMBER" --auto --squash --match-head-commit "$SYNC_HEAD"
    echo "Enabled auto-merge for standards sync PR #$PR_NUMBER"
  else
    echo "No active rule on $BASE_REF requires check, so standards sync PR #$PR_NUMBER stays manual."
  fi
else
  echo "An earlier run opened standards sync PR #$PR_NUMBER, so the App leaves its auto-merge as it is."
fi
`,
  },
};

describe('Standards sync broker credential contract', () => {
  it('pins exact fail-closed mappings, token isolation, and ordering', () => {
    assertSecuritySensitiveSteps(parsedWorkflow, consumerContracts);
    expect(parsedWorkflow.permissions).toEqual({ contents: 'read' });
    // The job token only fetches and checks for an open sync PR; every write
    // goes through a broker App token.
    expect(parsedWorkflow.jobs.sync.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(
      namedStep(parsedWorkflow, 'Checkout').with?.['persist-credentials'],
    ).toBe(false);
    expect(namedStep(parsedWorkflow, syncName).env).toBeUndefined();
    expect(
      workflowSource.match(/steps\.sync-branch\.outputs\.branch/gu) ?? [],
    ).toHaveLength(1);
  });

  // Matching must also catch the bracket and spacing variants of a reference.
  it.each([
    writerToken,
    compactExpression('steps.branch-writer-token.outputs.token'),
    expression("steps['branch-writer-token'].outputs['token']"),
    prToken,
    compactExpression('steps.pr-token.outputs.token'),
    expression("steps['pr-token'].outputs['token']"),
    mergeToken,
    compactExpression('steps.merge-token.outputs.token'),
    clientIdOutput,
    privateKeyOutput,
    compactExpression('steps.broker-app-private-key.outputs.value'),
    expression("steps['broker-app-private-key'].outputs['value']"),
  ])('rejects another step that reads %s', (reference) => {
    const { sync } = parsedWorkflow.jobs;
    const steps = [
      ...sync.steps,
      { name: 'Leak', env: { leaked: reference }, run: 'true' },
    ];
    expect(() =>
      assertSecuritySensitiveSteps(
        { ...parsedWorkflow, jobs: { sync: { ...sync, steps } } },
        consumerContracts,
      ),
    ).toThrow('must be read only by');
  });
});
