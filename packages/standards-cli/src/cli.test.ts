// Black-box integration tests: drive the sync CLI as a subprocess against
// throwaway temp fixtures and assert its documented status/stdout/stderr.

import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';
import {
  ACTUAL_UPSTREAM,
  cleanupTmpDirs,
  manifestPaths,
  mkTmp,
  type RunResult,
  runProcess,
  SOPS_ACTION,
  write,
  writeSyncManifest,
  yamlRunScript,
  yamlStep,
} from './cli-test-support';
import {
  CI_EXAMPLE_YAML,
  CI_SECRETS_YAML,
  ROOT_LINT_SCRIPTS,
  turboJson,
} from './structure-test-support';

const ENGINE = join(import.meta.dir, 'cli.ts');
const SYNC_WORKFLOW = join(
  ACTUAL_UPSTREAM,
  '.github/workflows/standards-sync.yml',
);
const AUTO_MERGE_WORKFLOW = join(
  ACTUAL_UPSTREAM,
  '.github/workflows/standards-auto-merge.yml',
);
const STANDARDS_WORKFLOW = join(
  ACTUAL_UPSTREAM,
  '.github/workflows/standards.yml',
);
const BUN_ARCHIVES = join(ACTUAL_UPSTREAM, 'nix/bun-archives.json');
const ROOT_MANIFEST = join(ACTUAL_UPSTREAM, 'package.json');
const NIX_SYSTEM_MATRIX_FILTER = join(
  ACTUAL_UPSTREAM,
  'nix/bun-system-matrix.jq',
);
const SOPS_VERSION_ASSIGNMENT = /version=v\d+\.\d+\.\d+/gu;
const SOPS_CHECKSUM_ASSIGNMENT = /sha=[a-f0-9]{64}/gu;
const SOPS_ARCHITECTURE_PIN =
  /(?:x86_64|aarch64)\) arch=[a-z0-9]+ asset=[0-9]+ sha=[a-f0-9]{64}/gu;
// `sha=`/`version=` alone also match the Bun, CLI, and actionlint pins that
// legitimately live in the canonical workflow, so ownership is asked of the one
// string only a SOPS installer has.
const SOPS_RELEASE_URL = /github\.com\/getsops\/sops\/releases\/download\//gu;
const ACTIONLINT_ASSET_PATTERN =
  /actionlint_\$\{version\}_linux_\$\{arch\}\.tar\.gz/u;
// actionlint 1.7.12 knows only the deprecated app-id of the v3 App token
// action, so the gate ignores exactly these two false positives for it.
const CLIENT_ID_LINT_IGNORE = String.raw`-ignore '^input "client-id" is not defined in action "actions/create-github-app-token@v3"\. '`;
const APP_ID_LINT_IGNORE = String.raw`-ignore '^missing input "app-id" which is required by action "actions/create-github-app-token@v3"\. '`;
const PINNED_STANDARDS_VERSION_PATTERN =
  /standards_version=(?<version>\d+\.\d+\.\d+)/u;
const MINIMUM_STANDARDS_VERSION_PATTERN =
  /MINIMUM_STANDARDS_VERSION: "(?<version>\d+\.\d+\.\d+)"/u;
const MAJOR_ACTION_REF = /^[^@\s]+@v\d+$/u;
const WRITE_PERMISSION_INPUT = /permission-\S+: write/u;
const SOURCE_REPOSITORY_CONDITION =
  "github.repository == 'davidvornholt/standards'";
const GATE_RUN_CONDITION =
  "!cancelled() && (!github.event.pull_request.draft || needs.draft-state.outputs.gate == 'true') && needs.reuse.outputs.proven != 'true'";
const BUN_PAYLOAD_CONDITION = "steps.payload.outputs.payload == 'bun'";
const onBunPayload = (condition: string): string =>
  `${BUN_PAYLOAD_CONDITION} && ${condition}`;
const TURBO_CACHE_SAVE_CONDITION = onBunPayload(
  "success() && github.ref == 'refs/heads/main' && steps.turbo-cache.outputs.cache-hit != 'true'",
);
const TURBO_CACHE_PRUNE_RUN = `set -euo pipefail
cache_dir=.turbo/cache
[ -d "$cache_dir" ] || exit 0
shopt -s nullglob
summaries=(.turbo/runs/*.json)
if [ "\${#summaries[@]}" -gt 0 ]; then
  used=$(jq -r '.tasks[].hash' "\${summaries[@]}")
  find "$cache_dir" -type f -printf '%f\\t%p\\n' |
    awk -F'\\t' -v used="$used" '
      BEGIN { split(used, hashes, "\\n"); for (i in hashes) keep[hashes[i]] }
      { hash = $1; sub(/[.-].*/, "", hash); if (!(hash in keep)) print $2 }' |
    xargs -r rm -f --
fi
find "$cache_dir" -type f -printf '%T@\\t%k\\t%p\\n' |
  sort -rn |
  awk -F'\\t' -v budget=$((2 * 1024 * 1024)) \\
    '{ total += $2; if (total > budget) print $3 }' |
  xargs -r rm -f --
`;
const ZSTD_INSTALL_STEP = {
  name: 'Install zstd for the Actions cache',
  if: "vars.CI_CODEBUILD_PROJECT != ''",
  run: `set -euo pipefail
version=1.5.5+dfsg2-2build1
case "$(uname -m)" in
  x86_64) arch=amd64; archive=https://archive.ubuntu.com/ubuntu; sha=bb14385ff3d6df723a686778dc5f87849f720a0add261b5de9bcd4915a490b2a ;;
  aarch64) arch=arm64; archive=https://ports.ubuntu.com/ubuntu-ports; sha=e054f8bf2c8b3f1d82a1e87352c1cb6f62887aac22a88b55f7dd715567f74bfd ;;
  *)
    echo "::error::No pinned zstd package for runner architecture $(uname -m)"
    exit 1
    ;;
esac
package="$RUNNER_TEMP/zstd.deb"
curl -sSfLo "$package" --retry 3 --retry-all-errors --connect-timeout 10 --max-time 60 "$archive/pool/main/libz/libzstd/zstd_\${version}_\${arch}.deb"
echo "$sha  $package" | sha256sum --check --quiet
dpkg-deb -x "$package" "$RUNNER_TEMP/zstd"
"$RUNNER_TEMP/zstd/usr/bin/zstd" --version
echo "$RUNNER_TEMP/zstd/usr/bin" >> "$GITHUB_PATH"
`,
};
const EXECUTABLE_MODE = 0o755;
const STD_PATHS: ReadonlyArray<string> = [
  'sync-standards.json',
  '.github/dependabot.yml',
  'managed',
];

type Lock = { upstream: string; sha: string; files: Record<string, string> };
type WorkflowJob = Record<string, unknown>;
type WorkflowStep = Record<string, unknown>;
type ParsedWorkflow = {
  env?: Record<string, unknown>;
  jobs: Record<string, WorkflowJob>;
};

const INVALID_POLICY_CASES = [
  [
    'malformed JSON',
    'not json',
    'sync-standards.local.json must contain valid JSON',
  ],
  [
    'a non-object root',
    'null',
    'sync-standards.local.json must be a JSON object',
  ],
  [
    'a wrong autoSync type',
    '{ "autoSync": "false" }',
    '"autoSync" must be a boolean',
  ],
  [
    'a wrong ref type',
    '{ "ref": 1 }',
    '"ref" must be a non-empty single-line string',
  ],
  [
    'a newline in ref',
    '{ "ref": "main\\npresent=false" }',
    '"ref" must be a non-empty single-line string',
  ],
  [
    'a carriage return in ref',
    '{ "ref": "main\\rpresent=false" }',
    '"ref" must be a non-empty single-line string',
  ],
  [
    'an unknown payload',
    '{ "payload": "rust" }',
    '"payload" must be "core" or "bun"',
  ],
  [
    'an unsupported field',
    '{ "branch": "stable" }',
    'contains unsupported field(s): branch',
  ],
  [
    'a string addons',
    '{ "addons": "pr-preview" }',
    '"addons" must be an array of unique add-on names',
  ],
  [
    'a repeated add-on',
    '{ "addons": ["pr-preview", "pr-preview"] }',
    '"addons" must be an array of unique add-on names',
  ],
] as const;

const DEPENDABOT = '.github/dependabot.yml';
const DEPENDABOT_MARKER = '  # Project-specific updates';
// What sync ships: the source's Dependabot config down to the marker line.
const DEPENDABOT_HEAD = [
  'version: 2',
  'updates:',
  '  - package-ecosystem: bun',
  '    directory: /',
  '    schedule:',
  '      interval: weekly',
  '  - package-ecosystem: github-actions',
  '    directory: /',
  '    schedule:',
  '      interval: weekly',
  DEPENDABOT_MARKER,
  '',
].join('\n');
// The source repository's own blocks, which never reach a consumer.
const SOURCE_OWN_UPDATES = [
  '  - package-ecosystem: npm',
  '    directory: /source-only',
  '    schedule:',
  '      interval: weekly',
  '',
].join('\n');
const OWN_UPDATES = [
  '  - package-ecosystem: nix',
  '    directory: /infra',
  '    schedule:',
  '      interval: weekly',
  '',
].join('\n');

const read = (root: string, rel: string): string =>
  readFileSync(join(root, rel), 'utf8');
const readLock = (root: string): Lock =>
  JSON.parse(read(root, 'sync-standards.lock')) as Lock;
const snapshotTree = (
  root: string,
  current = root,
  snapshot: Record<string, string> = {},
): Record<string, string> => {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) {
      snapshotTree(root, path, snapshot);
    } else {
      snapshot[relative(root, path)] = readFileSync(path).toString('base64');
    }
  }
  return snapshot;
};
const readProductionGithubFiles = (): ReadonlyArray<{
  readonly content: string;
  readonly path: string;
}> =>
  ['.github/workflows', '.github/actions'].flatMap((root) =>
    Object.entries(snapshotTree(join(ACTUAL_UPSTREAM, root))).map(
      ([path, content]) => ({
        content: Buffer.from(content, 'base64').toString('utf8'),
        path: `${root}/${path}`,
      }),
    ),
  );

const runExecutable = (
  executable: string,
  cwd: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
): RunResult => runProcess(executable, cwd, args, { ...process.env, ...env });
const run = (cwd: string, args: ReadonlyArray<string>): RunResult =>
  runExecutable('bun', cwd, [ENGINE, ...args]);

const workflowRunScript = (stepName: string): string =>
  yamlRunScript(SYNC_WORKFLOW, stepName);
const githubExpression = (expression: string): string =>
  `${'$'}{{ ${expression} }}`;
const DATABASE_RESOLVER_STEP_NAME = 'Resolve the database endpoint';
const DATABASE_RESOLVER_ENV = {
  CI_POSTGRES_USER: githubExpression("vars.CI_POSTGRES_USER || 'app'"),
  CI_POSTGRES_PASSWORD: githubExpression("vars.CI_POSTGRES_PASSWORD || 'app'"),
  CI_POSTGRES_DB: githubExpression("vars.CI_POSTGRES_DB || 'app'"),
};
const githubMatrixExpression = (property: string): string =>
  githubExpression(`matrix.${property}`);
const TURBO_CACHE_KEY = `turbo-trusted-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-${githubExpression('github.sha')}`;
const TURBO_CACHE_RESTORE_PREFIX = `turbo-trusted-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-`;
const BUN_CACHE_KEY = `bun-packages-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-${githubExpression("hashFiles('bun.lock')")}`;
const BUN_CACHE_RESTORE_PREFIX = `bun-packages-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-`;
// Off-main runs may consume prefix-matched snapshots, but main must restore by
// exact lock key so every snapshot it publishes is built from an empty store
// and stays history-free. actions/cache filters empty strings out of
// `restore-keys`, so resolving to '' on main means no fallback keys. The `!=
// main` orientation is load-bearing: the inverted `== main && '' || prefix`
// form would leak the fallback onto main because '' is falsy in Actions
// expressions.
const BUN_CACHE_RESTORE_KEYS = githubExpression(
  "github.ref != 'refs/heads/main' && format('bun-packages-v2-{0}-{1}-', runner.os, runner.arch) || ''",
);
const BUN_CACHE_PATH = '~/.bun/install/cache';
const BUN_CACHE_SAVE_CONDITION = onBunPayload(
  "success() && github.ref == 'refs/heads/main' && steps.bun-cache.outputs.cache-hit != 'true'",
);
const PLAYWRIGHT_CACHE_KEY = `playwright-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-${githubExpression("hashFiles('bun.lock')")}`;
const PLAYWRIGHT_CACHE_RESTORE_PREFIX = `playwright-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-`;
const PLAYWRIGHT_CACHE_RESTORE_KEYS = githubExpression(
  "github.ref != 'refs/heads/main' && format('playwright-v2-{0}-{1}-', runner.os, runner.arch) || ''",
);
const PLAYWRIGHT_CACHE_PATH = '~/.cache/ms-playwright';
const PLAYWRIGHT_CACHE_SAVE_CONDITION = onBunPayload(
  "success() && github.ref == 'refs/heads/main' && steps.browser-suite.outputs.present == 'true' && steps.playwright-cache.outputs.cache-hit != 'true'",
);
const PLAYWRIGHT_APT_CACHE_PATH = '~/.cache/playwright-apt';
const PLAYWRIGHT_APT_CACHE_DISTRO_PREFIX = `playwright-apt-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-${githubExpression('steps.playwright.outputs.distro')}-`;
const PLAYWRIGHT_APT_COLLECT_STEP = 'Collect the Playwright system packages';
const PLAYWRIGHT_APT_COLLECT_CONDITION = onBunPayload(
  "success() && github.ref == 'refs/heads/main' && steps.browser-suite.outputs.present == 'true'",
);
const PLAYWRIGHT_APT_COLLECT_RUN = `set -euo pipefail
shopt -s nullglob
dir="$HOME/.cache/playwright-apt"
rm -rf -- "$dir"
mkdir -p -- "$dir"
for deb in /var/cache/apt/archives/*.deb; do
  read -r package version architecture < <(dpkg-deb --show --showformat="\\\${Package} \\\${Version} \\\${Architecture}\\n" "$deb") || continue
  installed=$(dpkg-query --show --showformat="\\\${Version}" "$package:$architecture" 2>/dev/null || true)
  if [ -n "$version" ] && [ "$installed" = "$version" ]; then
    cp -- "$deb" "$dir/"
  fi
done
debs=("$dir"/*.deb)
if [ "\${#debs[@]}" -gt 0 ]; then
  echo "set=$(printf '%s\\n' "\${debs[@]##*/}" | sha256sum | cut -c1-16)" >> "$GITHUB_OUTPUT"
fi
`;
const NEXT_CACHE_KEY = `next-trusted-v1-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-${githubExpression('github.sha')}`;
const NEXT_CACHE_RESTORE_PREFIX = `next-trusted-v1-${githubExpression('runner.os')}-${githubExpression('runner.arch')}-`;
const NEXT_CACHE_PATH = 'apps/*/.next/cache/turbopack';
// Main never restores the Next.js compiler cache, so each snapshot it
// publishes comes from a cold build of its own commit.
const NEXT_CACHE_RESTORE_CONDITION = onBunPayload(
  "github.ref != 'refs/heads/main'",
);
const NEXT_CACHE_DETECT_CONDITION = onBunPayload(
  "success() && github.ref == 'refs/heads/main'",
);
const NEXT_CACHE_SAVE_CONDITION = `${NEXT_CACHE_DETECT_CONDITION} && steps.next-cache.outputs.present == 'true'`;
const NEXT_CACHE_DETECT_STEP = 'Detect a Next.js build cache';
const NEXT_CACHE_DETECT_RUN = `set -euo pipefail
shopt -s nullglob
caches=(apps/*/.next/cache/turbopack)
present=false
if (( \${#caches[@]} > 0 )); then
  cache_bytes=$(du --apparent-size --block-size=1 --summarize "\${caches[@]}" | awk '{ bytes += $1 } END { printf "%.0f", bytes }')
  if (( cache_bytes <= 512 * 1024 * 1024 )); then
    present=true
  else
    echo "::notice::Skipping Next.js build cache save: \${cache_bytes} bytes exceeds the 512 MiB snapshot budget."
  fi
fi
echo "present=$present" >> "$GITHUB_OUTPUT"
`;
// The fixture manifest pins a Bun version no real table has, so these cases
// keep testing discovery after the next Bun upgrade.
const FIXTURE_MANIFEST = '{"packageManager":"bun@9.9.9"}';
const FIXTURE_ARCHIVE =
  '{"asset":"bun-linux-x64-baseline.zip","assetId":1,"sha256":"1fc2edac843102909e3a1be1d8d9802cc6071cf074e67e88231f4ffe0f8b397b"}';
const runNixDiscovery = ({
  archives,
  filter,
  manifest,
}: {
  readonly archives: string | undefined;
  readonly filter: string | undefined;
  readonly manifest: string | undefined;
}): { readonly output: string; readonly result: RunResult } => {
  const fixture = mkTmp('nix-discovery-');
  const outputPath = join(fixture, 'github-output');
  if (filter !== undefined) {
    write(fixture, 'nix/bun-system-matrix.jq', filter);
  }
  if (archives !== undefined) {
    write(fixture, 'nix/bun-archives.json', archives);
  }
  if (manifest !== undefined) {
    write(fixture, 'package.json', manifest);
  }
  const result = runExecutable(
    'bash',
    fixture,
    [
      '-euo',
      'pipefail',
      '-c',
      yamlRunScript(STANDARDS_WORKFLOW, 'Discover Nix matrix'),
    ],
    { GITHUB_OUTPUT: outputPath },
  );
  return {
    output: existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '',
    result,
  };
};

const yamlJobs = (path: string): Record<string, WorkflowJob> => {
  const parsedWorkflow: unknown = parseYaml(readFileSync(path, 'utf8'));
  if (
    typeof parsedWorkflow !== 'object' ||
    parsedWorkflow === null ||
    !('jobs' in parsedWorkflow) ||
    typeof parsedWorkflow.jobs !== 'object' ||
    parsedWorkflow.jobs === null
  ) {
    throw new Error(`${path} must contain a jobs mapping`);
  }
  const jobs: Record<string, WorkflowJob> = {};
  for (const [jobName, job] of Object.entries(parsedWorkflow.jobs)) {
    if (typeof job !== 'object' || job === null) {
      throw new Error(`${path} job ${jobName} must be a mapping`);
    }
    jobs[jobName] = job as WorkflowJob;
  }
  return jobs;
};

const workflowSteps = (
  job: WorkflowJob | undefined,
  jobName: string,
): ReadonlyArray<WorkflowStep> => {
  if (job === undefined || !Array.isArray(job.steps)) {
    throw new Error(`Workflow job ${jobName} must contain a steps array`);
  }
  return job.steps.map((step, index) => {
    if (typeof step !== 'object' || step === null) {
      throw new Error(
        `Workflow job ${jobName} step ${index} must be a mapping`,
      );
    }
    return step as WorkflowStep;
  });
};

const parseWorkflow = (path: string): ParsedWorkflow => {
  const workflow: unknown = parseYaml(readFileSync(path, 'utf8'));
  if (
    typeof workflow !== 'object' ||
    workflow === null ||
    !('jobs' in workflow) ||
    typeof workflow.jobs !== 'object' ||
    workflow.jobs === null
  ) {
    throw new Error(`${path} must contain a jobs mapping`);
  }
  return workflow as ParsedWorkflow;
};

const assertQualityPostgresImage = (workflow: ParsedWorkflow): void => {
  const { services } = workflow.jobs.quality;
  if (typeof services !== 'object' || services === null) {
    throw new Error('Quality job must contain a services mapping');
  }
  const { postgres } = services as Record<string, unknown>;
  if (typeof postgres !== 'object' || postgres === null) {
    throw new Error('Quality job must contain a Postgres service mapping');
  }
  if ((postgres as Record<string, unknown>).image !== QUALITY_POSTGRES_IMAGE) {
    throw new Error(
      `Quality Postgres service must use ${QUALITY_POSTGRES_IMAGE}`,
    );
  }
};

const qualityStep = (workflow: ParsedWorkflow, name: string): WorkflowStep => {
  const step = workflowSteps(workflow.jobs.quality, 'quality').find(
    (candidate) => candidate.name === name,
  );
  if (step === undefined) {
    throw new Error(`Quality step not found: ${name}`);
  }
  return step;
};

const qualityEnvironment = (
  workflow: ParsedWorkflow,
): Record<string, unknown> => {
  const environment = workflow.jobs.quality.env;
  if (typeof environment === 'object' && environment !== null) {
    return environment as Record<string, unknown>;
  }
  if (environment !== undefined) {
    throw new Error('Quality job environment must be a mapping when present');
  }
  // The canonical quality job carries no job-level environment (DATABASE_URL
  // is resolved at runtime); attach one so mutation cases can still inject
  // rejected variables into the parsed workflow.
  const created: Record<string, unknown> = {};
  workflow.jobs.quality.env = created;
  return created;
};

const assertQualityCacheConsumers = (
  workflow: ParsedWorkflow,
): ReadonlyArray<WorkflowStep> => {
  const environment = qualityEnvironment(workflow);
  if (
    'BUN_INSTALL_CACHE_DIR' in environment ||
    'PLAYWRIGHT_BROWSERS_PATH' in environment
  ) {
    throw new Error(
      'Executable cache paths must be initialized after the runner context exists',
    );
  }
  const expectedConsumerSteps = [
    {
      name: 'Install dependencies',
      if: BUN_PAYLOAD_CONDITION,
      run: 'bun install --frozen-lockfile',
    },
    {
      name: 'Locate Playwright',
      if: onBunPayload("steps.browser-suite.outputs.present == 'true'"),
      id: 'playwright',
      run: `set -euo pipefail
playwright=$(find . -path '*/node_modules/.bin/playwright' -print -quit)
if [ -z "$playwright" ]; then
  echo "::error::Found a browser suite but no installed playwright binary. Declare @playwright/test in the workspace that owns the suite."
  exit 1
fi
version=$("$playwright" --version)
{
  echo "bin=$(realpath -s -- "$playwright")"
  echo "version=\${version##* }"
  echo "distro=$(. /etc/os-release && echo "$ID-$VERSION_ID")"
} >> "$GITHUB_OUTPUT"
`,
    },
    {
      name: 'Install Playwright Chromium',
      if: onBunPayload("steps.browser-suite.outputs.present == 'true'"),
      'timeout-minutes': 15,
      env: { PLAYWRIGHT: githubExpression('steps.playwright.outputs.bin') },
      run: `set -euo pipefail
# Playwright downloads its own Chromium. The runner's unused Chrome APT
# repository can break dependency installation with inconsistent metadata.
sudo rm -f /etc/apt/sources.list.d/google-chrome.list /etc/apt/sources.list.d/google-chrome.sources
# Images built from Ubuntu's container image, such as CodeBuild's,
# delete downloaded packages after every install, which would leave
# main nothing to publish.
sudo rm -f /etc/apt/apt.conf.d/docker-clean
system_packages=missing
shopt -s nullglob
debs=("$HOME"/.cache/playwright-apt/*.deb)
if [ "\${#debs[@]}" -gt 0 ]; then
  # apt takes a package from its archive directory when the index
  # lists the same version, and otherwise from the given file.
  sudo cp -- "\${debs[@]}" /var/cache/apt/archives/
  if sudo apt-get install -y -q --no-download --no-install-recommends "\${debs[@]/#"$HOME"\\/.cache\\/playwright-apt/\\/var\\/cache\\/apt\\/archives}" &&
    "$PLAYWRIGHT" install-deps --dry-run chromium; then
    system_packages=installed
  else
    echo "::notice::The cached system packages are incomplete; installing from the mirror."
  fi
fi
# Playwright runs as root so that the timeout also ends apt.
install_system_packages() {
  sudo env "PATH=$PATH" timeout --kill-after=10s 3m "$PLAYWRIGHT" install-deps chromium
}
use_main_archive() {
  sources=(/etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources)
  for source in "\${sources[@]}"; do
    [ -f "$source" ] || continue
    sudo sed -i -E 's#https?://[a-z0-9.-]+\\.(archive|ports)\\.ubuntu\\.com/#http://\\1.ubuntu.com/#g' "$source"
  done
}
# Third-party repositories on runner images publish their indexes
# non-atomically, so apt-get update fails while a mirror syncs. Retry
# that short window instead of failing the gate; a lasting failure
# still fails.
for attempt in 1 2 3; do
  if [ "$system_packages" = installed ] || { install_system_packages && system_packages=installed; }; then
    if "$PLAYWRIGHT" install chromium; then
      exit 0
    fi
  fi
  if [ "$attempt" -lt 3 ]; then
    echo "::warning::Playwright install attempt $attempt failed; retrying in 30 seconds."
    sleep 30
    # apt runs dpkg in a session of its own, which the timeout does
    # not end, so wait for it before finishing what it left undone.
    while pgrep -x dpkg >/dev/null; do
      sleep 5
    done
    sudo dpkg --configure -a
    use_main_archive
  fi
done
echo "::error::Playwright could not install Chromium and its system dependencies."
exit 1
`,
    },
    {
      name: 'Check',
      id: 'check',
      env: {
        PAYLOAD: githubExpression('steps.payload.outputs.payload'),
        STANDARDS_SKIP_GITHUB_CHECK: 'true',
        TURBO_RUN_SUMMARY: 'true',
      },
      run: `set -euo pipefail
if [ "$PAYLOAD" = core ]; then
  cd "$STANDARDS_SOURCE"
  bun --no-env-file packages/standards-cli/src/cli.ts check --dir "$GITHUB_WORKSPACE"
else
  bun run check
fi
`,
    },
  ];
  const consumerSteps = expectedConsumerSteps.map(({ name }) =>
    qualityStep(workflow, name),
  );
  if (!isDeepStrictEqual(consumerSteps, expectedConsumerSteps)) {
    throw new Error(
      'Executable cache initialization and consumers do not match the approved contract',
    );
  }
  return consumerSteps;
};

const assertNoQualityLocalActions = (
  steps: ReadonlyArray<WorkflowStep>,
): void => {
  if (
    steps.some(
      (step) => typeof step.uses === 'string' && step.uses.startsWith('./'),
    )
  ) {
    throw new Error(
      'Quality local actions require an explicit cache-boundary review',
    );
  }
};

const assertExactMainCacheCleanup = (workflow: ParsedWorkflow): void => {
  const steps = workflowSteps(workflow.jobs.quality, 'quality');
  for (const [store, restore, consumer, condition, path] of [
    [
      'Bun',
      'Restore the Bun package cache',
      'Install dependencies',
      onBunPayload(
        "github.ref == 'refs/heads/main' && steps.bun-cache.outputs.cache-hit != 'true'",
      ),
      '$HOME/.bun/install/cache',
    ],
    [
      'Playwright',
      'Restore the Playwright browser cache',
      'Install Playwright Chromium',
      onBunPayload(
        "github.ref == 'refs/heads/main' && steps.browser-suite.outputs.present == 'true' && steps.playwright-cache.outputs.cache-hit != 'true'",
      ),
      '$HOME/.cache/ms-playwright',
    ],
  ]) {
    const cleanup = qualityStep(
      workflow,
      `Discard non-exact main ${store} restore`,
    );
    requireExactWorkflowValue(
      cleanup,
      {
        name: `Discard non-exact main ${store} restore`,
        if: condition,
        run: `rm -rf -- "${path}"`,
      },
      'Main must discard non-exact executable cache restores',
    );
    if (
      steps.indexOf(cleanup) <= steps.indexOf(qualityStep(workflow, restore)) ||
      steps.indexOf(cleanup) >= steps.indexOf(qualityStep(workflow, consumer))
    ) {
      throw new Error(
        'Main cache cleanup must run between restore and installation',
      );
    }
  }
};

const assertNextCacheDetection = (workflow: ParsedWorkflow): void => {
  if (
    !isDeepStrictEqual(qualityStep(workflow, NEXT_CACHE_DETECT_STEP), {
      name: NEXT_CACHE_DETECT_STEP,
      id: 'next-cache',
      if: NEXT_CACHE_DETECT_CONDITION,
      run: NEXT_CACHE_DETECT_RUN,
    })
  ) {
    throw new Error(
      'Next.js cache publication must follow the approved detection program',
    );
  }
};

const EXPECTED_QUALITY_CACHE_STEPS = [
  {
    name: 'Restore the Turbo cache',
    id: 'turbo-cache',
    if: BUN_PAYLOAD_CONDITION,
    uses: 'actions/cache/restore@v6',
    with: {
      path: '.turbo/cache',
      key: TURBO_CACHE_KEY,
      'restore-keys': `${TURBO_CACHE_RESTORE_PREFIX}\n`,
    },
  },
  {
    name: 'Restore the Next.js build cache',
    if: NEXT_CACHE_RESTORE_CONDITION,
    uses: 'actions/cache/restore@v6',
    with: {
      path: NEXT_CACHE_PATH,
      key: NEXT_CACHE_KEY,
      'restore-keys': `${NEXT_CACHE_RESTORE_PREFIX}\n`,
    },
  },
  {
    name: 'Restore the Bun package cache',
    id: 'bun-cache',
    if: BUN_PAYLOAD_CONDITION,
    uses: 'actions/cache/restore@v6',
    with: {
      path: BUN_CACHE_PATH,
      key: BUN_CACHE_KEY,
      'restore-keys': BUN_CACHE_RESTORE_KEYS,
    },
  },
  {
    name: 'Restore the Playwright browser cache',
    if: onBunPayload("steps.browser-suite.outputs.present == 'true'"),
    id: 'playwright-cache',
    uses: 'actions/cache/restore@v6',
    with: {
      path: PLAYWRIGHT_CACHE_PATH,
      key: PLAYWRIGHT_CACHE_KEY,
      'restore-keys': PLAYWRIGHT_CACHE_RESTORE_KEYS,
    },
  },
  {
    name: 'Restore the Playwright system package cache',
    if: onBunPayload("steps.browser-suite.outputs.present == 'true'"),
    id: 'playwright-apt-cache',
    uses: 'actions/cache/restore@v6',
    with: {
      path: PLAYWRIGHT_APT_CACHE_PATH,
      key: `${PLAYWRIGHT_APT_CACHE_DISTRO_PREFIX}${githubExpression('steps.playwright.outputs.version')}-`,
      'restore-keys': `${PLAYWRIGHT_APT_CACHE_DISTRO_PREFIX}\n`,
    },
  },
  {
    name: 'Save the Bun package cache',
    if: BUN_CACHE_SAVE_CONDITION,
    uses: 'actions/cache/save@v6',
    with: { path: BUN_CACHE_PATH, key: BUN_CACHE_KEY },
  },
  {
    name: 'Save the Playwright browser cache',
    if: PLAYWRIGHT_CACHE_SAVE_CONDITION,
    uses: 'actions/cache/save@v6',
    with: { path: PLAYWRIGHT_CACHE_PATH, key: PLAYWRIGHT_CACHE_KEY },
  },
  {
    name: 'Save the Playwright system package cache',
    if: `${PLAYWRIGHT_APT_COLLECT_CONDITION} && steps.playwright-apt.outputs.set != '' && steps.playwright-apt-cache.outputs.cache-matched-key != format('playwright-apt-v2-{0}-{1}-{2}-{3}-{4}', runner.os, runner.arch, steps.playwright.outputs.distro, steps.playwright.outputs.version, steps.playwright-apt.outputs.set)`,
    uses: 'actions/cache/save@v6',
    with: {
      path: PLAYWRIGHT_APT_CACHE_PATH,
      key: `${PLAYWRIGHT_APT_CACHE_DISTRO_PREFIX}${githubExpression('steps.playwright.outputs.version')}-${githubExpression('steps.playwright-apt.outputs.set')}`,
    },
  },
  {
    name: 'Save the Next.js build cache',
    if: NEXT_CACHE_SAVE_CONDITION,
    uses: 'actions/cache/save@v6',
    with: { path: NEXT_CACHE_PATH, key: NEXT_CACHE_KEY },
  },
  {
    name: 'Save the Turbo cache',
    if: TURBO_CACHE_SAVE_CONDITION,
    uses: 'actions/cache/save@v6',
    with: { path: '.turbo/cache', key: TURBO_CACHE_KEY },
  },
];

const assertQualityCacheContract = (workflow: ParsedWorkflow): void => {
  assertQualityWorkflowContract(workflow);
  const steps = workflowSteps(workflow.jobs.quality, 'quality');
  const cacheSteps = steps.filter(
    (step) =>
      typeof step.uses === 'string' &&
      step.uses.toLowerCase().startsWith('actions/cache'),
  );
  assertNoQualityLocalActions(steps);
  assertExactMainCacheCleanup(workflow);
  if (!isDeepStrictEqual(cacheSteps, EXPECTED_QUALITY_CACHE_STEPS)) {
    throw new Error('Quality cache actions do not match the approved contract');
  }
  assertQualityCacheConsumers(workflow);

  const orderedIndices = [
    'Restore the Turbo cache',
    'Restore the Next.js build cache',
    'Restore the Bun package cache',
    'Install dependencies',
    'Locate Playwright',
    'Restore the Playwright browser cache',
    'Restore the Playwright system package cache',
    'Install Playwright Chromium',
    'Check',
    'Save the Bun package cache',
    'Save the Playwright browser cache',
    PLAYWRIGHT_APT_COLLECT_STEP,
    'Save the Playwright system package cache',
    NEXT_CACHE_DETECT_STEP,
    'Save the Next.js build cache',
    'Prune the Turbo cache before save',
    'Save the Turbo cache',
  ].map((name) => steps.indexOf(qualityStep(workflow, name)));
  for (const [index, stepIndex] of orderedIndices.entries()) {
    const previousIndex = orderedIndices[index - 1];
    if (
      stepIndex < 0 ||
      (previousIndex !== undefined && previousIndex >= stepIndex)
    ) {
      throw new Error(
        'Cache restore, consumers, prune, and save are out of order',
      );
    }
  }
  const pruneStep = qualityStep(workflow, 'Prune the Turbo cache before save');
  if (
    !isDeepStrictEqual(pruneStep, {
      name: 'Prune the Turbo cache before save',
      if: TURBO_CACHE_SAVE_CONDITION,
      run: TURBO_CACHE_PRUNE_RUN,
    })
  ) {
    throw new Error(
      'Turbo pruning must match the complete approved fail-closed program',
    );
  }
  assertNextCacheDetection(workflow);
  assertPlaywrightAptCollection(workflow);
};

const assertPlaywrightAptCollection = (workflow: ParsedWorkflow): void => {
  if (
    !isDeepStrictEqual(qualityStep(workflow, PLAYWRIGHT_APT_COLLECT_STEP), {
      name: PLAYWRIGHT_APT_COLLECT_STEP,
      id: 'playwright-apt',
      if: PLAYWRIGHT_APT_COLLECT_CONDITION,
      run: PLAYWRIGHT_APT_COLLECT_RUN,
    })
  ) {
    throw new Error(
      'Playwright system package publication must follow the approved collection program',
    );
  }
};

const moveQualityStepBefore = (
  workflow: ParsedWorkflow,
  stepName: string,
  beforeStepName: string,
): void => {
  const qualityJob = workflow.jobs.quality;
  if (!Array.isArray(qualityJob.steps)) {
    throw new Error('Quality job must contain a steps array');
  }
  const stepIndex = qualityJob.steps.findIndex(
    (candidate) =>
      typeof candidate === 'object' &&
      candidate !== null &&
      candidate.name === stepName,
  );
  const beforeIndex = qualityJob.steps.findIndex(
    (candidate) =>
      typeof candidate === 'object' &&
      candidate !== null &&
      candidate.name === beforeStepName,
  );
  if (stepIndex < 0 || beforeIndex < 0) {
    throw new Error('Expected quality cache steps are missing');
  }
  const [movedStep] = qualityJob.steps.splice(stepIndex, 1);
  const adjustedBeforeIndex = qualityJob.steps.findIndex(
    (candidate) =>
      typeof candidate === 'object' &&
      candidate !== null &&
      candidate.name === beforeStepName,
  );
  qualityJob.steps.splice(adjustedBeforeIndex, 0, movedStep);
};

const rejectedQualityCacheMutations = (
  mutations: ReadonlyArray<(workflow: ParsedWorkflow) => void>,
): ReadonlyArray<boolean> =>
  mutations.map((mutate) => {
    const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
    mutate(workflow);
    try {
      assertQualityCacheContract(workflow);
      return false;
    } catch {
      return true;
    }
  });

// The bun payload declares its Bun in package.json. The core payload runs the
// standards CLI under the Bun that the standards source declares.
const QUALITY_BUN_VERSION =
  'steps.bun.outputs.version || steps.standards-source.outputs.bun-version';

const assertQualityWorkflowContract = (workflow: ParsedWorkflow): void => {
  const steps = workflowSteps(workflow.jobs.quality, 'quality');
  const bunSteps = [
    qualityStep(workflow, 'Read Bun version'),
    qualityStep(workflow, 'Setup Bun'),
    qualityStep(workflow, 'Verify Bun version'),
  ];
  const expectedBunSteps: ReadonlyArray<WorkflowStep> = [
    {
      name: 'Read Bun version',
      id: 'bun',
      if: BUN_PAYLOAD_CONDITION,
      run: `set -euo pipefail
if ! package_manager="$(jq -er '.packageManager | select(type == "string" and test("^bun@(0|[1-9][0-9]*)\\\\.(0|[1-9][0-9]*)\\\\.(0|[1-9][0-9]*)$"))' package.json)"; then
  echo '::error::package.json packageManager must pin an exact bun@x.y.z version'
  exit 1
fi
echo "version=\${package_manager#bun@}" >> "$GITHUB_OUTPUT"
`,
    },
    {
      name: 'Setup Bun',
      uses: 'oven-sh/setup-bun@v2',
      with: { 'bun-version': githubExpression(QUALITY_BUN_VERSION) },
    },
    {
      name: 'Verify Bun version',
      env: {
        EXPECTED_BUN_VERSION: githubExpression(QUALITY_BUN_VERSION),
      },
      run: `set -euo pipefail
actual="$(bun --version)"
if [[ "$actual" != "$EXPECTED_BUN_VERSION" ]]; then
  echo "::error::Expected Bun $EXPECTED_BUN_VERSION, received $actual"
  exit 1
fi
`,
    },
  ];
  if (!isDeepStrictEqual(bunSteps, expectedBunSteps)) {
    throw new Error(
      'The quality workflow must install and verify the exact Bun packageManager version',
    );
  }
  const bunIndices = bunSteps.map((step) => steps.indexOf(step));
  if (
    bunIndices.some((index, position) => {
      const previous = bunIndices[position - 1];
      return index < 0 || (previous !== undefined && previous >= index);
    })
  ) {
    throw new Error('The quality workflow Bun steps are out of order');
  }
  const resolverIndex = steps.findIndex(
    (step) => step.name === DATABASE_RESOLVER_STEP_NAME,
  );
  const installIndex = steps.findIndex(
    (step) => step.name === 'Install dependencies',
  );
  const [, , verifyBunIndex] = bunIndices;
  if (resolverIndex < 0 || resolverIndex >= installIndex) {
    throw new Error(
      'The quality workflow must resolve the database endpoint before installing dependencies',
    );
  }
  if (
    installIndex < 0 ||
    verifyBunIndex === undefined ||
    verifyBunIndex >= installIndex
  ) {
    throw new Error(
      'The quality workflow must verify Bun before installing dependencies',
    );
  }
};

// The block-scalar entries of a checkout step's `sparse-checkout` input, so a
// test can pin the whole list instead of spot-checking individual paths.
const sparseCheckoutPaths = (step: WorkflowStep): ReadonlyArray<string> => {
  const inputs = step.with;
  if (
    typeof inputs !== 'object' ||
    inputs === null ||
    !('sparse-checkout' in inputs) ||
    typeof inputs['sparse-checkout'] !== 'string'
  ) {
    throw new Error('Step has no block-scalar sparse-checkout input');
  }
  return inputs['sparse-checkout']
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
};

// The single answer to "is this a workflow file", shared by both workflow
// enumerators so a new accepted spelling can never reach only one of them. One
// caller passes a repo-relative path and the other a bare directory entry name,
// so this stays a suffix question and the name promises nothing about shape.
const hasWorkflowExtension = (candidate: string): boolean =>
  candidate.endsWith('.yml') || candidate.endsWith('.yaml');

const canonicalWorkflowPaths = (
  syncManifestPath: string,
): ReadonlyArray<string> =>
  manifestPaths(syncManifestPath).filter(
    (path) =>
      path.startsWith('.github/workflows/') && hasWorkflowExtension(path),
  );

// This merge-time ratchet keeps configurable routing on the exact compatible
// canonical jobs. It catches accidental workflow drift after review; it does
// not authorize a request before CodeBuild starts a runner for the queued job.
const CONFIGURABLE_RUNNER_VARIABLE_OCCURRENCES = 34;
const QUALITY_JOB_NAME = 'quality';
const CODEBUILD_JOB_TIMEOUT_MINUTES = 30;
const LOOKUP_JOB_TIMEOUT_MINUTES = 5;
const AUTO_MERGE_JOB_TIMEOUT_MINUTES = 10;
const WORKFLOW_JOB_HEADER_PATTERN = /^ {2}[a-z0-9-]+:\s*$/mu;
const CODEBUILD_RUNNER = githubExpression(
  "vars.CI_CODEBUILD_PROJECT != '' && format('codebuild-{0}-{1}-{2}-small', vars.CI_CODEBUILD_PROJECT, github.run_id, github.run_attempt) || 'ubuntu-latest'",
);
const QUALITY_RUNNER = githubExpression(
  "vars.CI_CODEBUILD_PROJECT != '' && format('codebuild-{0}-{1}-{2}-{3}', vars.CI_CODEBUILD_PROJECT, github.run_id, github.run_attempt, vars.CI_CODEBUILD_QUALITY_SIZE || 'medium') || 'ubuntu-latest'",
);
const QUALITY_TIMEOUT_MINUTES = 30;
// Preview images build on a large runner by default, because the build
// decides how soon a preview is ready.
const PR_PREVIEW_BUILD_RUNNER = githubExpression(
  "vars.CI_CODEBUILD_PROJECT != '' && format('codebuild-{0}-{1}-{2}-{3}', vars.CI_CODEBUILD_PROJECT, github.run_id, github.run_attempt, vars.CI_CODEBUILD_PR_PREVIEW_SIZE || 'large') || 'ubuntu-latest'",
);
const DOCKER_HUB_POSTGRES_IMAGE = 'postgres:18-alpine';
const PUBLIC_ECR_POSTGRES_IMAGE =
  'public.ecr.aws/docker/library/postgres:18-alpine';
// CodeBuild pulls the Docker Library image from public ECR, and GitHub-hosted
// runners pull it from Docker Hub, which exempts them from its rate limit.
const QUALITY_POSTGRES_IMAGE = githubExpression(
  `vars.CI_CODEBUILD_PROJECT != '' && '${PUBLIC_ECR_POSTGRES_IMAGE}' || '${DOCKER_HUB_POSTGRES_IMAGE}'`,
);
const CONFIGURABLE_RUNNER_CONTRACTS = {
  '.github/workflows/pr-preview-build.yml:build': {
    runner: PR_PREVIEW_BUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/pr-preview-build.yml:teardown': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: LOOKUP_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/pr-preview-deploy.yml:preview': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/pr-preview-deploy.yml:reconcile': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards-auto-merge.yml:dependabot': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: AUTO_MERGE_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards-auto-merge.yml:sync': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: AUTO_MERGE_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards-auto-merge.yml:pending': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: AUTO_MERGE_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards-auto-merge.yml:update': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: AUTO_MERGE_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards-sync.yml:policy': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards-sync.yml:sync': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards.yml:draft-state': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: LOOKUP_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards.yml:required-check': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards.yml:nix-discovery': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: CODEBUILD_JOB_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards.yml:quality': {
    runner: QUALITY_RUNNER,
    timeoutMinutes: QUALITY_TIMEOUT_MINUTES,
  },
  '.github/workflows/standards.yml:reuse': {
    runner: CODEBUILD_RUNNER,
    timeoutMinutes: LOOKUP_JOB_TIMEOUT_MINUTES,
  },
} as const;
const GITHUB_DEFAULT_JOB_TIMEOUT_MINUTES = 360;

const assertQualityRunnerContract = (workflow: ParsedWorkflow): void => {
  const qualityJob = workflow.jobs[QUALITY_JOB_NAME];
  if (
    !isDeepStrictEqual(
      {
        runner: qualityJob?.['runs-on'],
        timeoutMinutes: qualityJob?.['timeout-minutes'],
      },
      {
        runner: QUALITY_RUNNER,
        timeoutMinutes: QUALITY_TIMEOUT_MINUTES,
      },
    )
  ) {
    throw new Error(
      'The quality job must use the approved runner precedence, CodeBuild label, and timeout',
    );
  }
};

const inspectCanonicalWorkflowRunnerBoundaries = (
  upstream: string,
): {
  readonly configurableRunnerJobs: Readonly<Record<string, unknown>>;
  readonly configurableRunnerOccurrences: number;
  readonly fixedRunnerJobDefinitions: ReadonlyArray<{
    readonly definition: string;
    readonly id: string;
  }>;
  readonly fixedRunnerJobs: Readonly<Record<string, unknown>>;
  readonly workflowPaths: ReadonlyArray<string>;
} => {
  const workflowPaths = canonicalWorkflowPaths(
    join(upstream, 'sync-standards.json'),
  );
  let configurableRunnerOccurrences = 0;
  const configurableRunnerJobs: Record<string, unknown> = {};
  const fixedRunnerJobs: Record<string, unknown> = {};
  const fixedRunnerJobDefinitions: Array<{
    readonly definition: string;
    readonly id: string;
  }> = [];
  for (const workflowPath of workflowPaths) {
    const absolutePath = join(upstream, workflowPath);
    const workflow = readFileSync(absolutePath, 'utf8');
    configurableRunnerOccurrences +=
      workflow.match(
        /vars\.(?:CI_CODEBUILD_PROJECT|CI_CODEBUILD_QUALITY_SIZE|CI_RUNNER)/gu,
      )?.length ?? 0;
    for (const [jobName, job] of Object.entries(yamlJobs(absolutePath))) {
      const id = `${workflowPath}:${jobName}`;
      if (id in CONFIGURABLE_RUNNER_CONTRACTS) {
        configurableRunnerJobs[id] = {
          runner: job['runs-on'],
          timeoutMinutes: job['timeout-minutes'],
        };
      } else {
        fixedRunnerJobs[id] = job['runs-on'];
        fixedRunnerJobDefinitions.push({
          definition: JSON.stringify(job),
          id,
        });
      }
    }
  }
  return {
    configurableRunnerJobs,
    configurableRunnerOccurrences,
    fixedRunnerJobDefinitions,
    fixedRunnerJobs,
    workflowPaths,
  };
};

const assertFixedRunnerJobsDoNotUseConfigurableRunner = (
  jobDefinitions: ReadonlyArray<{
    readonly definition: string;
    readonly id: string;
  }>,
): void => {
  const violations = jobDefinitions
    .filter(
      ({ definition }) =>
        definition.includes('vars.CI_RUNNER') ||
        definition.includes('vars.CI_CODEBUILD_PROJECT') ||
        definition.includes('vars.CI_CODEBUILD_QUALITY_SIZE'),
    )
    .map(({ id }) => id);
  if (violations.length > 0) {
    throw new Error(
      `Jobs outside the approved compatible set select a configurable runner: ${violations.join(', ')}.`,
    );
  }
};

const replaceJobRunner = (
  source: string,
  jobName: string,
  currentRunner: string,
): string => {
  const jobHeader = `\n  ${jobName}:\n`;
  const jobStart = source.indexOf(jobHeader);
  if (jobStart === -1) {
    throw new Error(`Workflow has no ${jobName} job`);
  }
  const remainingJobs = source.slice(jobStart + jobHeader.length);
  const nextJobOffset = remainingJobs.search(WORKFLOW_JOB_HEADER_PATTERN);
  const jobEnd =
    nextJobOffset === -1
      ? source.length
      : jobStart + jobHeader.length + nextJobOffset;
  const job = source.slice(jobStart, jobEnd);
  const mutatedJob = job.replace(
    `runs-on: ${currentRunner}`,
    'runs-on: ubuntu-latest',
  );
  if (mutatedJob === job) {
    throw new Error(`${jobName} does not use the expected runner`);
  }
  return `${source.slice(0, jobStart)}${mutatedJob}${source.slice(jobEnd)}`;
};

const canonicalFixtureWithRunnerMutation = (
  id: string,
  currentRunner: string,
): string => {
  const separator = id.lastIndexOf(':');
  const workflowPath = id.slice(0, separator);
  const jobName = id.slice(separator + 1);
  const fixture = mkTmp('canonical-codebuild-runner-mutation-');
  for (const path of canonicalWorkflowPaths(
    join(ACTUAL_UPSTREAM, 'sync-standards.json'),
  )) {
    const source = readFileSync(join(ACTUAL_UPSTREAM, path), 'utf8');
    write(
      fixture,
      path,
      path === workflowPath
        ? replaceJobRunner(source, jobName, currentRunner)
        : source,
    );
  }
  write(
    fixture,
    'sync-standards.json',
    readFileSync(join(ACTUAL_UPSTREAM, 'sync-standards.json'), 'utf8'),
  );
  return fixture;
};

const productionWorkflowPaths = (
  workflowDirectory = join(ACTUAL_UPSTREAM, '.github/workflows'),
): ReadonlyArray<string> =>
  readdirSync(workflowDirectory, {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && hasWorkflowExtension(entry.name))
    .map((entry) => join(workflowDirectory, entry.name));

const externalActionUses = (path: string): ReadonlyArray<string> =>
  Object.values(yamlJobs(path)).flatMap((job) => {
    const jobUses =
      typeof job.uses === 'string' && !job.uses.startsWith('./')
        ? [job.uses]
        : [];
    const { steps } = job;
    if (!Array.isArray(steps)) {
      return jobUses;
    }
    return [
      ...jobUses,
      ...steps.flatMap((step) => {
        if (
          typeof step !== 'object' ||
          step === null ||
          !('uses' in step) ||
          typeof step.uses !== 'string' ||
          step.uses.startsWith('./')
        ) {
          return [];
        }
        return [step.uses];
      }),
    ];
  });

const workflowTriggerNames = (path: string): ReadonlyArray<string> => {
  const parsedWorkflow: unknown = parseYaml(readFileSync(path, 'utf8'));
  if (
    typeof parsedWorkflow !== 'object' ||
    parsedWorkflow === null ||
    !('on' in parsedWorkflow) ||
    typeof parsedWorkflow.on !== 'object' ||
    parsedWorkflow.on === null
  ) {
    throw new Error(`${path} must declare event triggers`);
  }
  return Object.keys(parsedWorkflow.on);
};

const runWorkflowVersionGuard = (version: string): RunResult => {
  const fixture = mkTmp('sync-version-');
  write(
    fixture,
    'node_modules/@davidvornholt/standards/package.json',
    JSON.stringify({ version }),
  );
  return runExecutable(
    'bash',
    fixture,
    [
      '-euo',
      'pipefail',
      '-c',
      workflowRunScript('Require compatible standards CLI'),
    ],
    { MINIMUM_STANDARDS_VERSION: '0.35.0' },
  );
};

// A fake upstream: its own manifest, a `template/` seed dir, two managed files.
const buildUpstream = (paths: ReadonlyArray<string> = STD_PATHS): string => {
  const up = mkTmp('sync-up-');
  writeSyncManifest(up, up, paths);
  write(up, 'template/seed.txt', 'seed original\n');
  write(up, 'template/.envrc', 'use flake\n');
  write(up, 'template/flake.nix', '{}\n');
  write(up, 'template/flake.lock', '{}\n');
  write(up, 'template/biome.jsonc', '{"extends":["./biome.base.jsonc"]}\n');
  write(up, DEPENDABOT, `${DEPENDABOT_HEAD}${SOURCE_OWN_UPDATES}`);
  write(
    up,
    'template/package.json',
    JSON.stringify({
      packageManager: 'bun@1.4.0',
      workspaces: ['apps/*'],
      scripts: {
        standards: 'standards',
        check:
          'standards check && turbo run lint check-types test build test:browser --output-logs=errors-only',
        'check:fix':
          'standards check && turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
        ...ROOT_LINT_SCRIPTS,
      },
      devDependencies: { '@davidvornholt/standards': '0.1.0' },
    }),
  );
  write(
    up,
    'template/apps/web/package.json',
    JSON.stringify({
      name: '@repo/web',
      version: '0.0.0',
      scripts: { 'check-types': 'tsc --noEmit', test: 'bun test' },
    }),
  );
  write(
    up,
    'template/apps/web/tsconfig.json',
    '{ "extends": "@davidvornholt/typescript-config/base" }\n',
  );
  write(up, 'template/turbo.json', turboJson());
  write(up, 'template/secrets/ci.example.yaml', CI_EXAMPLE_YAML);
  write(up, 'managed/a.txt', 'alpha\n');
  write(up, 'managed/b.txt', 'beta\n');
  return up;
};
// Init seeds the plaintext example, but the encrypted secrets/ci.yaml is
// per-repo and provisioned by the adopter; the structure gate requires it, so
// the fixture provisions the same shape with fake ciphertext.
const initConsumer = (up: string): { consumer: string; result: RunResult } => {
  const consumer = mkTmp('sync-cons-');
  git(consumer, ['init', '--quiet']);
  const result = run(consumer, ['init', '--from', up, '--dir', consumer]);
  write(consumer, 'secrets/ci.yaml', CI_SECRETS_YAML);
  return { consumer, result };
};
const sync = (
  up: string,
  consumer: string,
  extra: ReadonlyArray<string> = [],
): RunResult =>
  run(consumer, ['sync', ...extra, '--from', up, '--dir', consumer]);

const git = (dir: string, args: ReadonlyArray<string>): string =>
  execFileSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();

const exerciseSeededGitignore = (
  consumer: string,
): {
  ignoredOutput: string;
  ignoredPaths: ReadonlyArray<string>;
  lockIgnoreStatus: number;
} => {
  const ignoredPaths = [
    'node_modules/package/index.js',
    '.direnv/flake-profile',
    '.turbo/cache/state',
    'dist/app.js',
    '.next/server/app.js',
    'debug.log',
    'mise.local.toml',
    '.claude/worktrees/task/src/wip.ts',
  ];
  for (const path of ignoredPaths) {
    write(consumer, path, 'ignored\n');
  }
  const unignoredPath = 'src/not-ignored.ts';
  write(consumer, unignoredPath, 'export {};\n');
  const emptyExcludes = join(consumer, '.git/test-empty-global-excludes');
  write(consumer, '.git/test-empty-global-excludes', '');
  const isolatedExcludes = ['-c', `core.excludesFile=${emptyExcludes}`];
  const ignoredOutput = git(consumer, [
    ...isolatedExcludes,
    'check-ignore',
    '--',
    ...ignoredPaths,
    unignoredPath,
  ]);
  const lockIgnoreStatus = runExecutable('git', consumer, [
    '-C',
    consumer,
    ...isolatedExcludes,
    'check-ignore',
    '--quiet',
    '--',
    'sync-standards.lock',
  ]).status;
  return { ignoredOutput, ignoredPaths, lockIgnoreStatus };
};

// A git-backed upstream with two commits: tag `v1` holds the original managed
// content while `main` has moved on. `file://` forces the remote-source code
// path that a plain local path would bypass.
const buildGitUpstream = (): {
  up: string;
  url: string;
  taggedSha: string;
} => {
  const up = buildUpstream();
  git(up, ['init', '--quiet', '-b', 'main']);
  git(up, ['add', '-A']);
  git(up, ['commit', '--quiet', '-m', 'v1']);
  git(up, ['tag', 'v1']);
  const taggedSha = git(up, ['rev-parse', 'HEAD']);
  write(up, 'managed/a.txt', 'alpha v2\n');
  git(up, ['add', '-A']);
  git(up, ['commit', '--quiet', '-m', 'v2']);
  return { up, url: `file://${up}`, taggedSha };
};

afterEach(cleanupTmpDirs);

describe('init', () => {
  it('rejects a source Dependabot config without the marker before seeding', () => {
    const up = buildUpstream();
    write(up, DEPENDABOT, 'version: 2\nupdates: []\n');
    const consumer = mkTmp('sync-cons-');
    write(consumer, 'owned.txt', 'unchanged\n');
    const before = snapshotTree(consumer);

    const result = run(consumer, ['init', '--from', up, '--dir', consumer]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `source ${DEPENDABOT} has no "${DEPENDABOT_MARKER.trimStart()}" line`,
    );
    expect(snapshotTree(consumer)).toEqual(before);
  });

  it('refuses an existing Dependabot config without the marker before seeding', () => {
    const consumer = mkTmp('sync-cons-');
    write(consumer, DEPENDABOT, 'version: 2\nupdates: []\n');
    const before = snapshotTree(consumer);

    const result = run(consumer, [
      'init',
      '--from',
      buildUpstream(),
      '--dir',
      consumer,
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${DEPENDABOT} has no "${DEPENDABOT_MARKER.trimStart()}" line`,
    );
    expect(snapshotTree(consumer)).toEqual(before);
  });

  it('seeds a template-only file, mirrors managed files, writes lock', () => {
    const { consumer, result } = initConsumer(buildUpstream());
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('seeded seed.txt');
    expect(result.stdout).toContain('init complete:');
    expect(read(consumer, 'seed.txt')).toBe('seed original\n');
    expect(read(consumer, DEPENDABOT)).toBe(DEPENDABOT_HEAD);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(readLock(consumer).files['managed/a.txt']).toBeDefined();
  });

  it('never clobbers a pre-existing seed destination', () => {
    const up = buildUpstream();
    const consumer = mkTmp('sync-cons-');
    write(consumer, 'seed.txt', 'mine\n');
    const result = run(consumer, ['init', '--from', up, '--dir', consumer]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('kept seed.txt (already present)');
    expect(read(consumer, 'seed.txt')).toBe('mine\n');
  });

  it('refuses to re-initialize when a lock already exists', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, 'managed/a.txt', 'local edit\n');
    const again = run(consumer, ['init', '--from', up, '--dir', consumer]);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('already initialized');
    expect(read(consumer, 'managed/a.txt')).toBe('local edit\n');
  });

  it('errors when a managed path overlaps a seed target', () => {
    const { consumer, result } = initConsumer(buildUpstream(['seed.txt']));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('overlaps seed path');
    expect(existsSync(join(consumer, 'sync-standards.lock'))).toBe(false);
  });

  it('seeds the actual template with empty workspace roots', () => {
    const { consumer, result } = initConsumer(ACTUAL_UPSTREAM);
    expect(result.status).toBe(0);
    expect(run(consumer, ['structure', '--dir', consumer]).status).toBe(0);
    git(consumer, ['init', '--quiet']);
    git(consumer, [
      'remote',
      'add',
      'origin',
      'https://github.com/davidvornholt/standards.git',
    ]);
    const check = runExecutable(
      'bun',
      consumer,
      [ENGINE, 'check', '--dir', consumer],
      { STANDARDS_SKIP_GITHUB_CHECK: 'true' },
    );
    expect(check.status).toBe(0);
    expect(check.stdout).toContain(
      'live settings check skipped because STANDARDS_SKIP_GITHUB_CHECK=true',
    );
    expect(result.stdout).toContain('seeded .gitignore');
    expect(read(consumer, '.gitignore')).toBe(
      read(ACTUAL_UPSTREAM, 'template/.gitignore'),
    );
    const gitignore = exerciseSeededGitignore(consumer);
    expect(gitignore.ignoredOutput).toBe(gitignore.ignoredPaths.join('\n'));
    expect(gitignore.lockIgnoreStatus).toBe(1);
  });
});

describe('check', () => {
  it('rejects a tracked NUL even when the other local gates pass', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, 'bad.ts', '// hidden\0');
    git(consumer, ['add', '--', 'bad.ts']);
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('raw control character U+0000');
  });

  it('passes right after init', () => {
    const { consumer } = initConsumer(buildUpstream());
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(0);
    expect(check.stdout).toContain(
      'canonical path(s) match the last synced state',
    );
  });

  it('checks the raw Biome directive contract from the consumer lock', () => {
    const up = buildUpstream();
    write(
      up,
      'managed/a.txt',
      `documentation containing ${['biome', 'ignore'].join('-')}\n`,
    );
    const { consumer } = initConsumer(up);

    const check = run(consumer, ['check', '--dir', consumer]);

    expect(check.status).toBe(1);
    expect(check.stdout).toContain(
      'canonical path(s) match the last synced state',
    );
    expect(check.stderr).toContain(
      'canonical file(s) contain the forbidden inline Biome directive token',
    );
    expect(check.stderr).toContain('managed/a.txt');
  });

  it('fails and reports modified when a managed file is edited', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, 'managed/a.txt', 'tampered\n');
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(
      'canonical path(s) drifted from the last synced state',
    );
    expect(check.stderr).toContain('modified: managed/a.txt');
  });

  it('fails and reports missing when a managed file is deleted', () => {
    const { consumer } = initConsumer(buildUpstream());
    rmSync(join(consumer, 'managed/a.txt'));
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('missing:  managed/a.txt');
  });

  it('fails closed when the lock is missing', () => {
    const consumer = mkTmp('sync-cons-');
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('no non-empty sync-standards.lock found');
  });

  it('aggregates malformed root JSON with independent gate problems', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, 'managed/a.txt', 'tampered\n');
    write(consumer, 'biome.jsonc', '{}\n');
    write(consumer, '.github/settings.json', '{"repository":{},"rulesets":[]}');
    write(
      consumer,
      '.github/settings.local.json',
      '{"repository":{},"rulesets":[]}',
    );
    write(consumer, 'package.json', '{ malformed');

    const check = run(import.meta.dir, ['check', '--dir', consumer]);

    expect(check.status).toBe(1);
    expect(check.stderr).toContain('modified: managed/a.txt');
    expect(check.stderr).toContain('biome.jsonc must extend');
    expect(check.stderr).toContain('package.json must contain valid JSON');
    expect(check.stderr).toContain(
      'package.json must exist and contain a JSON object',
    );
    expect(check.stderr).toContain(
      'cannot determine the GitHub repository from the origin remote',
    );
    expect(
      check.stderr.split('package.json must contain valid JSON'),
    ).toHaveLength(2);
    expect(check.stderr).not.toContain('JSON Parse error');
  });
});

describe('doctor', () => {
  it('reports every missing integration seam together', () => {
    const consumer = mkTmp('sync-cons-');
    write(consumer, 'package.json', '{}');
    const doctor = run(consumer, ['doctor', '--dir', consumer]);
    expect(doctor.status).toBe(1);
    expect(doctor.stderr).toContain('biome.jsonc must extend');
    expect(doctor.stderr).toContain(`${DEPENDABOT} must exist`);
    expect(doctor.stderr).toContain('@davidvornholt/standards');
    expect(doctor.stderr).toContain('script "check"');
    expect(doctor.stderr).toContain('script "check:fix"');
  });

  it('rejects a biome.jsonc that names the base without extending it', () => {
    const { consumer } = initConsumer(buildUpstream());
    for (const biome of [
      '{\n  // "extends": ["./biome.base.jsonc"]\n  "linter": { "enabled": false }\n}\n',
      '{ "extends": [], "files": { "includes": ["./biome.base.jsonc"] } }\n',
    ]) {
      write(consumer, 'biome.jsonc', biome);
      const doctor = run(consumer, ['doctor', '--dir', consumer]);
      expect(doctor.status).toBe(1);
      expect(doctor.stderr).toContain('biome.jsonc must extend');
    }
  });

  it('rejects non-executing standards check scripts', () => {
    const { consumer } = initConsumer(buildUpstream());
    const manifest = JSON.parse(read(consumer, 'package.json')) as {
      scripts: Record<string, string>;
    };
    manifest.scripts.check = 'echo standards check';
    manifest.scripts['check:fix'] = 'standards check --help';
    write(consumer, 'package.json', JSON.stringify(manifest));
    const doctor = run(consumer, ['doctor', '--dir', consumer]);
    expect(doctor.status).toBe(1);
    expect(doctor.stderr).toContain('script "check" must run standards check');
    expect(doctor.stderr).toContain(
      'script "check:fix" must run standards check',
    );
  });
});

describe('Dependabot config split', () => {
  const withDailyBun = (text: string): string =>
    text.replace('interval: weekly', 'interval: daily');

  it("keeps the repository's own update blocks below the marker through sync and check", () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, DEPENDABOT, `${read(consumer, DEPENDABOT)}${OWN_UPDATES}`);
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);
    write(
      up,
      DEPENDABOT,
      `${withDailyBun(DEPENDABOT_HEAD)}${SOURCE_OWN_UPDATES}`,
    );

    const dry = sync(up, consumer, ['--dry-run']);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain(`would update ${DEPENDABOT}`);
    expect(read(consumer, DEPENDABOT)).toBe(`${DEPENDABOT_HEAD}${OWN_UPDATES}`);

    const synced = sync(up, consumer);
    expect(synced.status).toBe(0);
    expect(synced.stdout).not.toContain('locally-modified');
    expect(read(consumer, DEPENDABOT)).toBe(
      `${withDailyBun(DEPENDABOT_HEAD)}${OWN_UPDATES}`,
    );
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);
  });

  it('flags an edit above the marker and says where own blocks go', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, DEPENDABOT, withDailyBun(read(consumer, DEPENDABOT)));

    const check = run(consumer, ['check', '--dir', consumer]);

    expect(check.status).toBe(1);
    expect(check.stderr).toContain(`modified: ${DEPENDABOT}`);
    expect(check.stderr).toContain(
      `this repository's own update blocks go below "${DEPENDABOT_MARKER.trimStart()}"`,
    );
  });

  it('refuses to sync over a config without the marker and writes nothing', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, DEPENDABOT, 'version: 2\nupdates: []\n');
    write(up, 'managed/a.txt', 'alpha v2\n');
    const before = snapshotTree(consumer);

    const result = sync(up, consumer);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${DEPENDABOT} has no "${DEPENDABOT_MARKER.trimStart()}" line`,
    );
    expect(snapshotTree(consumer)).toEqual(before);
  });
});

describe('Dependabot config validation', () => {
  it.each([
    [
      'a block that repeats a shared one',
      '  - package-ecosystem: bun\n    directory: /./\n    schedule:\n      interval: daily\n',
      `${DEPENDABOT} has more than one update block for package-ecosystem "bun", directory "/"`,
    ],
    [
      'malformed YAML',
      '  - package-ecosystem: [\n',
      `${DEPENDABOT} must contain valid YAML`,
    ],
  ])('reports %s below the marker', (_label, own, message) => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, DEPENDABOT, `${read(consumer, DEPENDABOT)}${own}`);

    const doctor = run(consumer, ['doctor', '--dir', consumer]);

    expect(doctor.status).toBe(1);
    expect(doctor.stderr).toContain(message);
  });

  it('accepts a shared ecosystem and directory for another target branch', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(
      consumer,
      DEPENDABOT,
      `${read(consumer, DEPENDABOT)}  - package-ecosystem: bun\n    directory: /\n    target-branch: release\n    schedule:\n      interval: weekly\n`,
    );

    const doctor = run(consumer, ['doctor', '--dir', consumer]);

    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toContain('consumer integration seams are wired');
  });

  it('reports a config that lost its marker', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(
      consumer,
      DEPENDABOT,
      `${read(consumer, DEPENDABOT).replace(`${DEPENDABOT_MARKER}\n`, '')}${OWN_UPDATES}`,
    );

    const doctor = run(consumer, ['doctor', '--dir', consumer]);

    expect(doctor.status).toBe(1);
    expect(doctor.stderr).toContain(
      `${DEPENDABOT} has no "${DEPENDABOT_MARKER.trimStart()}" line`,
    );
  });
});

describe('Dependabot config safety in sync', () => {
  // A consumer with its own blocks and an upstream change waiting to sync.
  const pendingSync = (own: string): { up: string; consumer: string } => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, DEPENDABOT, `${read(consumer, DEPENDABOT)}${own}`);
    write(up, 'managed/a.txt', 'alpha v2\n');
    return { up, consumer };
  };

  it.each([
    [
      'a line that extends the last shared block',
      '    open-pull-requests-limit: 0\n',
      `${DEPENDABOT} changes shared update block 2 below "# Project-specific updates"`,
    ],
    [
      'a second marker line',
      `${OWN_UPDATES}${DEPENDABOT_MARKER}\n`,
      `${DEPENDABOT} has more than one "# Project-specific updates" line`,
    ],
  ])('refuses %s before writing anything', (_label, own, message) => {
    const { up, consumer } = pendingSync(own);
    const before = snapshotTree(consumer);

    for (const args of [['--dry-run'], []]) {
      const result = sync(up, consumer, args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }
    expect(snapshotTree(consumer)).toEqual(before);
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(message);
  });

  it("keeps the first own block when the source's marker line ends the file", () => {
    const { up, consumer } = pendingSync(OWN_UPDATES);
    write(up, DEPENDABOT, DEPENDABOT_HEAD.replace('weekly', 'daily').trimEnd());

    const synced = sync(up, consumer);

    expect(synced.status).toBe(0);
    expect(read(consumer, DEPENDABOT)).toBe(
      `${DEPENDABOT_HEAD.replace('weekly', 'daily')}${OWN_UPDATES}`,
    );
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);
  });
});

describe('retired Dependabot base and overlay', () => {
  const BASE = '.github/dependabot.base.yml';
  const LOCAL = '.github/dependabot.local.yml';
  const SHARED = DEPENDABOT_HEAD.replace(`${DEPENDABOT_MARKER}\n`, '');

  // The layout a consumer synced before the config became one file: a locked
  // base, the repository's overlay, and the merge sync generated from both.
  const retiredConsumer = (up: string): string => {
    const { consumer } = initConsumer(up);
    const { files, ...lock } = readLock(consumer);
    const { [DEPENDABOT]: hash = '', ...rest } = files;
    write(
      consumer,
      'sync-standards.lock',
      `${JSON.stringify({ ...lock, files: { ...rest, [BASE]: hash } }, null, 2)}\n`,
    );
    write(consumer, BASE, SHARED);
    write(consumer, LOCAL, `updates:\n${OWN_UPDATES}`);
    write(consumer, DEPENDABOT, `# GENERATED FILE\n${SHARED}${OWN_UPDATES}`);
    return consumer;
  };

  it('fails sync and check with the migration steps and writes nothing', () => {
    const up = buildUpstream();
    const consumer = retiredConsumer(up);
    const before = snapshotTree(consumer);

    for (const args of [
      ['sync', '--from', up, '--dir', consumer],
      ['sync', '--dry-run', '--from', up, '--dir', consumer],
      ['check', '--dir', consumer],
    ]) {
      const result = run(consumer, args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${BASE} and ${LOCAL} are retired`);
      expect(result.stderr).toContain(
        `move the update blocks from ${LOCAL} below it`,
      );
    }
    expect(snapshotTree(consumer)).toEqual(before);
  });

  it('syncs once the repository follows the migration steps', () => {
    const up = buildUpstream();
    const consumer = retiredConsumer(up);
    write(
      consumer,
      DEPENDABOT,
      `# GENERATED FILE\n${SHARED}${DEPENDABOT_MARKER}\n${OWN_UPDATES}`,
    );
    rmSync(join(consumer, BASE));
    rmSync(join(consumer, LOCAL));

    const synced = sync(up, consumer);

    expect(synced.status).toBe(0);
    expect(synced.stdout).toContain(`stale lock entry ${BASE}`);
    expect(read(consumer, DEPENDABOT)).toBe(`${DEPENDABOT_HEAD}${OWN_UPDATES}`);
    const locked = Object.keys(readLock(consumer).files);
    expect(locked).toContain(DEPENDABOT);
    expect(locked).not.toContain(BASE);
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);
  });
});

describe('structure', () => {
  const tsconfigProblem =
    'apps/web: tsconfig.json must extend @davidvornholt/typescript-config';

  it('check rejects non-executing root gate modes', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(
      consumer,
      'package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        scripts: {
          check:
            'standards check && turbo run lint check-types test build test:browser --output-logs=errors-only --dry',
          'check:fix':
            'standards check && turbo run lint:fix check-types test build test:browser --output-logs=errors-only --version',
        },
        devDependencies: { '@davidvornholt/standards': '0.1.0' },
      }),
    );
    const check = run(consumer, ['check', '--dir', consumer]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('monorepo structure problem(s)');
    expect(check.stderr).toContain('root script "check" must run');
    expect(check.stderr).toContain('root script "check:fix" must run');
  });

  it('the structure command validates structure in isolation', () => {
    const { consumer } = initConsumer(buildUpstream());
    const ok = run(consumer, ['structure', '--dir', consumer]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('workspace layout matches the standards');
  });

  it.each([
    [
      'commented-out',
      '{ // "extends": "@davidvornholt/typescript-config/base"\n}',
    ],
    [
      'nested',
      '{"compilerOptions":{"extends":"@davidvornholt/typescript-config/base"}}',
    ],
    ['lookalike scope', '{"extends":"@other/typescript-config/base"}'],
    [
      'lookalike name',
      '{"extends":"@davidvornholt/typescript-config-copy/base"}',
    ],
    ['empty export', '{"extends":"@davidvornholt/typescript-config/"}'],
    [
      'traversal export',
      '{"extends":"@davidvornholt/typescript-config/../evil"}',
    ],
    ['malformed', '{"extends":"@davidvornholt/typescript-config/base"'],
  ])('rejects %s tsconfig inheritance', (_label, tsconfig) => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, 'apps/web/tsconfig.json', tsconfig);
    const result = run(consumer, ['structure', '--dir', consumer]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(tsconfigProblem);
  });

  it.each([
    [
      'JSONC string',
      '{ // shared strict defaults\n"extends":"@davidvornholt/typescript-config/base",\n}',
    ],
    [
      'extends array',
      '{"extends":["./generated.json","@davidvornholt/typescript-config/next"]}',
    ],
    [
      'tanstack-start preset',
      '{"extends":"@davidvornholt/typescript-config/tanstack-start"}',
    ],
  ])('accepts canonical inheritance through a %s', (_label, tsconfig) => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, 'apps/web/tsconfig.json', tsconfig);
    expect(run(consumer, ['structure', '--dir', consumer]).status).toBe(0);
  });
});

describe('sync', () => {
  it('uses new managed paths from the upstream manifest immediately', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    write(up, 'newly-managed.txt', 'new\n');
    writeSyncManifest(up, up, [...STD_PATHS, 'newly-managed.txt']);

    const result = sync(up, consumer);

    expect(result.status).toBe(0);
    expect(read(consumer, 'newly-managed.txt')).toBe('new\n');
    expect(readLock(consumer).files['newly-managed.txt']).toBeDefined();
    const dry = sync(up, consumer, ['--dry-run']);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('dry run: already in sync; no changes');
  });

  it('deletes a consumer file removed from upstream and prunes the lock', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    rmSync(join(up, 'managed/b.txt'));
    const result = sync(up, consumer);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('deleted managed/b.txt (removed upstream)');
    expect(existsSync(join(consumer, 'managed/b.txt'))).toBe(false);
    expect(readLock(consumer).files['managed/b.txt']).toBeUndefined();
  });

  it('updates a changed upstream file and check passes afterward', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    write(up, 'managed/a.txt', 'alpha v2\n');
    const result = sync(up, consumer);
    expect(result.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha v2\n');
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);
  });

  it('dry-run writes nothing, then a real sync applies the change', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    const lockBefore = read(consumer, 'sync-standards.lock');
    write(up, 'managed/a.txt', 'alpha v2\n');
    const dry = sync(up, consumer, ['--dry-run']);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('would update managed/a.txt');
    expect(dry.stdout).toContain(
      'dry run: 0 to create, 1 to update, 0 to delete, 0 to drop',
    );
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(read(consumer, 'sync-standards.lock')).toBe(lockBefore);
    sync(up, consumer);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha v2\n');
  });
});

describe('ref pinning', () => {
  it('syncs the tagged snapshot with --ref and main without it', () => {
    const { up, url, taggedSha } = buildGitUpstream();
    const { consumer } = initConsumer(up);

    const pinned = sync(url, consumer, ['--ref', 'v1']);
    expect(pinned.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(readLock(consumer).sha).toBe(taggedSha);

    const tracking = sync(url, consumer);
    expect(tracking.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha v2\n');
  });

  it('syncs a raw commit sha and records the exact pin', () => {
    const { up, url, taggedSha } = buildGitUpstream();
    const { consumer } = initConsumer(up);

    const result = sync(url, consumer, ['--ref', taggedSha]);

    expect(result.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(readLock(consumer).sha).toBe(taggedSha);
  });

  it('init honors --ref for a pinned first mirror', () => {
    const { url, taggedSha } = buildGitUpstream();
    const consumer = mkTmp('sync-cons-');
    const result = run(consumer, [
      'init',
      '--from',
      url,
      '--ref',
      'v1',
      '--dir',
      consumer,
    ]);
    expect(result.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(readLock(consumer).sha).toBe(taggedSha);
  });

  it('fails with an actionable error for an unknown ref', () => {
    const { up, url } = buildGitUpstream();
    const { consumer } = initConsumer(up);
    const result = sync(url, consumer, ['--ref', 'v9']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot fetch "v9"');
  });

  it('rejects an option-like ref without changing the consumer', () => {
    const { up, url } = buildGitUpstream();
    const { consumer } = initConsumer(up);
    const managedBefore = read(consumer, 'managed/a.txt');
    const lockBefore = read(consumer, 'sync-standards.lock');

    const result = sync(url, consumer, ['--ref', '-u']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot fetch "-u"');
    expect(read(consumer, 'managed/a.txt')).toBe(managedBefore);
    expect(read(consumer, 'sync-standards.lock')).toBe(lockBefore);
  });

  it('rejects --ref combined with a local path source', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    const result = sync(up, consumer, ['--ref', 'v1']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--ref requires a git URL source');
  });
});

describe('sync policy file', () => {
  it('sync honors a checked-in pin and an explicit --ref overrides it', () => {
    const { up, url, taggedSha } = buildGitUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, 'sync-standards.local.json', '{ "ref": "v1" }\n');

    const pinned = sync(url, consumer);
    expect(pinned.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(readLock(consumer).sha).toBe(taggedSha);

    const overridden = sync(url, consumer, ['--ref', 'main']);
    expect(overridden.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha v2\n');
  });

  it('init honors a checked-in pin for the first mirror', () => {
    const { url, taggedSha } = buildGitUpstream();
    const consumer = mkTmp('sync-cons-');
    write(consumer, 'sync-standards.local.json', '{ "ref": "v1" }\n');
    const result = run(consumer, ['init', '--from', url, '--dir', consumer]);
    expect(result.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(readLock(consumer).sha).toBe(taggedSha);
  });

  it('ignores the pin for a local-path source, which is used as-is', () => {
    const { up } = buildGitUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, 'sync-standards.local.json', '{ "ref": "v1" }\n');
    const result = sync(up, consumer);
    expect(result.status).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha v2\n');
  });
});

describe('sync policy validation', () => {
  // Every invalid shape fails inside readSyncPolicy, which init and sync call
  // before selecting a ref or source, so one shape proves the ordering for
  // each entry point. The doctor and check cases below cover every shape.
  it('validates the policy before explicit refs and local sources', () => {
    const policy = '{ "ref": "main\\npresent=false" }';
    const expectedError = '"ref" must be a non-empty single-line string';
    const { up, url } = buildGitUpstream();
    const { consumer } = initConsumer(up);
    write(consumer, 'sync-standards.local.json', policy);

    for (const extra of [
      ['--ref', 'main'],
      ['--ref', 'main', '--dry-run'],
    ]) {
      const result = sync(url, consumer, extra);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(expectedError);
    }

    const localSync = sync(up, consumer);
    expect(localSync.status).toBe(1);
    expect(localSync.stderr).toContain(expectedError);

    for (const source of [url, up]) {
      const initTarget = mkTmp('sync-cons-');
      write(initTarget, 'sync-standards.local.json', policy);
      const args =
        source === url
          ? ['init', '--from', source, '--ref', 'main', '--dir', initTarget]
          : ['init', '--from', source, '--dir', initTarget];
      const result = run(initTarget, args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(expectedError);
    }
  });

  it.each(INVALID_POLICY_CASES)(
    'doctor and check reject %s',
    (_label, policy, expectedError) => {
      const { consumer } = initConsumer(buildUpstream());
      write(consumer, 'sync-standards.local.json', policy);

      for (const command of ['doctor', 'check']) {
        const result = run(consumer, [command, '--dir', consumer]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(expectedError);
      }
    },
  );

  it('doctor and check accept a valid policy', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(
      consumer,
      'sync-standards.local.json',
      '{ "autoSync": false, "ref": "v1" }\n',
    );

    expect(run(consumer, ['doctor', '--dir', consumer]).status).toBe(0);
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);
  });
});

type PackedCliInstallation = {
  readonly consumer: string;
  readonly help: RunResult;
  readonly sourceProfile: RunResult;
};

const requireSuccessfulStage = (stage: string, result: RunResult): void => {
  if (result.status !== 0) {
    throw new Error(`${stage} failed: ${result.stderr}`);
  }
};

const installPackedCli = (): PackedCliInstallation => {
  const packed = mkTmp('standards-pack-');
  const pack = runExecutable('bun', join(import.meta.dir, '..'), [
    'pm',
    'pack',
    '--destination',
    packed,
    '--quiet',
  ]);
  requireSuccessfulStage('pack', pack);
  const tarball = pack.stdout.trim();
  if (tarball.length === 0) {
    throw new Error('pack succeeded without reporting a tarball');
  }

  const consumer = mkTmp('sync-cons-');
  write(
    consumer,
    'package.json',
    JSON.stringify({
      version: '0.0.0',
      private: true,
      packageManager: 'bun@1.4.0',
      workspaces: ['apps/*'],
      scripts: {
        standards: 'standards',
        check:
          'standards check && turbo run lint check-types test build test:browser --output-logs=errors-only',
        'check:fix':
          'standards check && turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
        ...ROOT_LINT_SCRIPTS,
      },
      devDependencies: {
        '@davidvornholt/standards': `file:${tarball}`,
      },
    }),
  );
  const install = runExecutable('bun', consumer, [
    'install',
    '--ignore-scripts',
  ]);
  requireSuccessfulStage('install', install);

  const help = runExecutable('bun', consumer, ['standards', 'help']);
  const sourceProfile = runExecutable('bun', consumer, [
    'standards',
    'structure',
    '--profile',
    'source',
    '--dir',
    ACTUAL_UPSTREAM,
  ]);
  return { consumer, help, sourceProfile };
};

describe('packed artifact token contract', () => {
  it('enforces the canonical token contract from a consumer lock', () => {
    const { consumer: runner } = installPackedCli();
    const upstream = buildUpstream();
    write(
      upstream,
      'managed/a.txt',
      `documentation containing ${['biome', 'ignore'].join('-')}\n`,
    );
    const consumer = mkTmp('sync-cons-');
    expect(
      runExecutable('bun', runner, [
        'standards',
        'init',
        '--from',
        upstream,
        '--dir',
        consumer,
      ]).status,
    ).toBe(0);

    const check = runExecutable('bun', runner, [
      'standards',
      'check',
      '--dir',
      consumer,
    ]);

    expect(check.status).toBe(1);
    expect(check.stdout).toContain(
      'canonical path(s) match the last synced state',
    );
    expect(check.stderr).toContain(
      'canonical file(s) contain the forbidden inline Biome directive token',
    );
    expect(check.stderr).toContain('managed/a.txt');
  });
});

describe('packed artifact distribution', () => {
  it('ships the Dependabot split and honors the workflow sync pin', () => {
    const installation = installPackedCli();
    expect(installation.help.status).toBe(0);
    expect(installation.help.stdout).toContain('Usage: standards <command>');
    expect(installation.sourceProfile.stderr).toBe('');
    expect(installation.sourceProfile.status).toBe(0);
    const { consumer } = installation;
    git(consumer, ['init', '--quiet']);
    const installedSettingsParser = runExecutable('bun', consumer, [
      '-e',
      [
        `import { loadGithubSettings } from ${JSON.stringify(join(consumer, 'node_modules/@davidvornholt/standards/src/github-settings.ts'))};`,
        'const loaded = loadGithubSettings(',
        '  JSON.stringify({ repository: {}, rulesets: [], labels: [{ name: "triaged", color: "0e8a16", description: "Approved" }] }),',
        '  JSON.stringify({ repository: {}, rulesets: [], labels: [] }),',
        ');',
        'if (loaded.merged?.labels[0]?.name !== "triaged" || loaded.problems.length !== 0) process.exit(1);',
      ].join('\n'),
    ]);
    expect(installedSettingsParser.stderr).toBe('');
    expect(installedSettingsParser.status).toBe(0);

    const { up, url } = buildGitUpstream();
    const check = (): RunResult =>
      runExecutable('bun', consumer, ['standards', 'check', '--dir', consumer]);
    expect(
      runExecutable('bun', consumer, [
        'standards',
        'init',
        '--from',
        up,
        '--dir',
        consumer,
      ]).status,
    ).toBe(0);
    write(consumer, 'secrets/ci.yaml', CI_SECRETS_YAML);
    const own = `${DEPENDABOT_HEAD}${OWN_UPDATES}`;
    write(consumer, DEPENDABOT, own);
    expect(check().status).toBe(0);
    write(
      consumer,
      DEPENDABOT,
      own.replace('interval: weekly', 'interval: daily'),
    );
    const drifted = check();
    expect(drifted.status).toBe(1);
    expect(drifted.stderr).toContain(`modified: ${DEPENDABOT}`);
    write(consumer, 'sync-standards.local.json', '{ "ref": "v1" }\n');
    expect(
      runExecutable('bun', consumer, [
        'standards',
        'sync',
        '--from',
        url,
        '--dir',
        consumer,
      ]).status,
    ).toBe(0);
    expect(read(consumer, 'managed/a.txt')).toBe('alpha\n');
    expect(read(consumer, DEPENDABOT)).toBe(own);
    expect(check().status).toBe(0);
  });
});

describe('canonical standards workflow security boundaries', () => {
  it('declares squash as the only supported merge method at both enforcement layers', () => {
    const declaration = JSON.parse(
      readFileSync(join(ACTUAL_UPSTREAM, '.github/settings.json'), 'utf8'),
    ) as {
      readonly repository: Readonly<Record<string, unknown>>;
      readonly rulesets: ReadonlyArray<Readonly<Record<string, unknown>>>;
    };
    const protectMain = declaration.rulesets.find(
      (ruleset) => ruleset.name === 'Protect main',
    );
    const rules = Array.isArray(protectMain?.rules)
      ? protectMain.rules.filter(
          (rule): rule is Readonly<Record<string, unknown>> =>
            typeof rule === 'object' && rule !== null,
        )
      : [];
    const pullRequest = rules.find((rule) => rule.type === 'pull_request');

    expect(declaration.repository).toMatchObject({
      allow_merge_commit: false,
      allow_rebase_merge: false,
      allow_squash_merge: true,
    });
    expect(pullRequest?.parameters).toMatchObject({
      allowed_merge_methods: ['squash'],
    });
  });

  it('enumerates exactly the known production workflow files', () => {
    // Pin the enumerated set, not just its size. This enumeration shares one
    // workflow-file predicate with the canonical runner-boundary ratchet, so a
    // narrowing made for that one must fail here instead of silently dropping a
    // workflow — publish-standards-cli.yml above all — out of every check that
    // walks production workflows.
    expect(
      productionWorkflowPaths()
        .map((path) => relative(ACTUAL_UPSTREAM, path))
        .toSorted((left, right) => left.localeCompare(right)),
      'The production workflow inventory no longer matches this list. If you added a workflow, add its path to the expected list below. If a path went missing, the shared workflow-file predicate stopped matching it and the workflow has fallen out of these security checks — restore the predicate instead of editing the list.',
    ).toEqual([
      '.github/workflows/bun-upgrade.yml',
      '.github/workflows/pr-preview-build.yml',
      '.github/workflows/pr-preview-deploy.yml',
      '.github/workflows/publish-standards-cli.yml',
      '.github/workflows/standards-auto-merge.yml',
      '.github/workflows/standards-sync.yml',
      '.github/workflows/standards.yml',
    ]);
  });

  it('uses major-version tags for every external action in every production workflow', () => {
    const uses = productionWorkflowPaths().flatMap(externalActionUses);

    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) {
      expect(use).toMatch(MAJOR_ACTION_REF);
    }
  });

  it.each([
    [
      'full-SHA step-level action',
      [
        'jobs:',
        '  fixture:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: owner/action@0123456789abcdef0123456789abcdef01234567',
        '',
      ].join('\n'),
    ],
    [
      'branch-pinned job-level reusable workflow',
      [
        'jobs:',
        '  fixture:',
        '    uses: owner/repo/.github/workflows/check.yml@main',
        '',
      ].join('\n'),
    ],
  ])('detects a non-major-tag %s', (_label, workflow) => {
    const fixture = mkTmp('workflow-action-version-policy-');
    const path = join(fixture, 'fixture.yml');
    write(fixture, 'fixture.yml', workflow);

    expect(externalActionUses(path)).toHaveLength(1);
    expect(externalActionUses(path)[0]).not.toMatch(MAJOR_ACTION_REF);
  });

  it('includes .yaml workflows in the production action-version ratchet', () => {
    const fixture = mkTmp('workflow-action-version-policy-yaml-');
    write(
      fixture,
      'release.yaml',
      [
        'jobs:',
        '  publish:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: owner/action@main',
        '',
      ].join('\n'),
    );

    const uses = productionWorkflowPaths(fixture).flatMap(externalActionUses);
    expect(uses).toEqual(['owner/action@main']);
    expect(uses[0]).not.toMatch(MAJOR_ACTION_REF);
  });
});

describe('canonical standards workflow Postgres service', () => {
  it('picks the Docker Library registry by runner', () => {
    expect(() =>
      assertQualityPostgresImage(parseWorkflow(STANDARDS_WORKFLOW)),
    ).not.toThrow();

    for (const image of [
      DOCKER_HUB_POSTGRES_IMAGE,
      PUBLIC_ECR_POSTGRES_IMAGE,
    ]) {
      const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
      const { services } = workflow.jobs.quality as {
        readonly services: Record<string, Record<string, unknown>>;
      };
      services.postgres = { ...services.postgres, image };

      expect(() => assertQualityPostgresImage(workflow)).toThrow(
        `Quality Postgres service must use ${QUALITY_POSTGRES_IMAGE}`,
      );
    }
  });

  // The image's init server listens on the Unix socket only and restarts
  // before the real server accepts TCP, so a one-second probe must use TCP
  // or the job could start before the database endpoint resolves.
  it('probes the TCP listener every second while Postgres starts', () => {
    const { services } = parseWorkflow(STANDARDS_WORKFLOW).jobs.quality as {
      readonly services: Record<string, Record<string, unknown>>;
    };
    expect(services.postgres?.options).toBe(
      [
        `--health-cmd "pg_isready -h 127.0.0.1 -U ${githubExpression("vars.CI_POSTGRES_USER || 'app'")} -d ${githubExpression("vars.CI_POSTGRES_DB || 'app'")}"`,
        '--health-interval 10s',
        '--health-timeout 5s',
        '--health-retries 10',
        '--health-start-period 30s',
        '--health-start-interval 1s',
      ].join(' '),
    );
  });

  it('skips disk syncs because its data is disposable', () => {
    const { services } = parseWorkflow(STANDARDS_WORKFLOW).jobs.quality as {
      readonly services: Record<string, Record<string, unknown>>;
    };
    expect(services.postgres?.env).toEqual(
      expect.objectContaining({
        POSTGRES_INITDB_ARGS:
          '--no-sync --set fsync=off --set synchronous_commit=off --set full_page_writes=off',
      }),
    );
  });
});

const SETTINGS_CHECK_STEP_NAMES = [
  'Checkout settings inputs',
  'Install pinned settings checker',
  'Check GitHub settings',
  'Require all standards gates',
] as const;
const SETTINGS_SKIP_ENVIRONMENT = 'STANDARDS_SKIP_GITHUB_CHECK';

const requireExactWorkflowValue = (
  actual: unknown,
  expected: unknown,
  message: string,
): void => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(message);
  }
};

const settingsSkipBindings = (
  workflow: ParsedWorkflow,
): ReadonlyArray<{ readonly location: string; readonly value: unknown }> => {
  const bindings: Array<{
    readonly location: string;
    readonly value: unknown;
  }> = [];
  const recordBinding = (env: unknown, location: string): void => {
    if (
      typeof env === 'object' &&
      env !== null &&
      SETTINGS_SKIP_ENVIRONMENT in env
    ) {
      bindings.push({
        location,
        value: (env as Record<string, unknown>)[SETTINGS_SKIP_ENVIRONMENT],
      });
    }
  };

  recordBinding(workflow.env, 'workflow.env');
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    recordBinding(job.env, `jobs.${jobName}.env`);
    for (const [index, step] of workflowSteps(job, jobName).entries()) {
      const stepName = typeof step.name === 'string' ? step.name : `${index}`;
      recordBinding(step.env, `jobs.${jobName}.steps.${stepName}.env`);
    }
  }
  return bindings;
};

const assertSettingsTrustBoundary = (
  workflow: ParsedWorkflow,
): ReadonlyArray<WorkflowStep> => {
  const checkSteps = workflowSteps(workflow.jobs['required-check'], 'check');
  requireExactWorkflowValue(
    checkSteps.map((step) => step.name),
    SETTINGS_CHECK_STEP_NAMES,
    'The check job must contain only the four trusted steps in order',
  );

  requireExactWorkflowValue(
    checkSteps,
    JSON.parse(
      readFileSync(
        join(import.meta.dir, 'fixtures/trusted-settings-steps.json'),
        'utf8',
      ),
    ),
    'Trusted settings steps must match their complete reviewed bodies',
  );
  const [checkoutStep] = checkSteps;
  requireExactWorkflowValue(
    checkoutStep?.uses,
    'actions/checkout@v7',
    'The check job must use the canonical checkout action',
  );
  requireExactWorkflowValue(
    sparseCheckoutPaths(checkoutStep ?? {}),
    ['.github/settings.json', '.github/settings.local.json'],
    'The check job may check out only declarative settings inputs',
  );
  requireExactWorkflowValue(
    checkoutStep?.with,
    {
      'persist-credentials': false,
      'sparse-checkout': '.github/settings.json\n.github/settings.local.json\n',
      'sparse-checkout-cone-mode': false,
    },
    'The check job checkout must stay sparse and credential-free',
  );
  requireExactWorkflowValue(
    settingsSkipBindings(workflow),
    [
      {
        location: 'jobs.quality.steps.Check.env',
        value: 'true',
      },
    ],
    'Only the quality Check step may skip its nested GitHub settings check',
  );
  return checkSteps;
};

describe('canonical standards workflow settings security', () => {
  it('isolates the settings comparison from repository-controlled executable code', () => {
    const workflowSource = readFileSync(STANDARDS_WORKFLOW, 'utf8');
    const workflow = parseWorkflow(STANDARDS_WORKFLOW);
    const settingsJobSource = JSON.stringify(workflow.jobs['required-check']);
    const [, installStep, settingsStep] = assertSettingsTrustBoundary(workflow);
    const installRun = String(installStep?.run);
    const settingsRun = String(settingsStep?.run);

    // The job holds no durable credential, so it needs no executable file from
    // the repository at all: declarative settings inputs and nothing else.
    expect(settingsJobSource).not.toContain('GITHUB_ENV');
    // Only the reuse and draft-state jobs bind a GitHub CLI token: the
    // workflow token, in jobs that run no repository code.
    expect(workflowSource.match(/GH_TOKEN:.*/gu)).toEqual([
      `GH_TOKEN: ${githubExpression('github.token')}`,
      `GH_TOKEN: ${githubExpression('github.token')}`,
      `GH_TOKEN: ${githubExpression('github.token')}`,
    ]);
    for (const [job, name] of [
      ['reuse', 'Prove a validated pull request result'],
      ['reuse', 'Request stale cache publication'],
      ['draft-state', 'Decide whether this draft run gates its head'],
    ] as const) {
      expect(
        workflowSteps(workflow.jobs[job], job).find(
          (step) => step.name === name,
        )?.env,
      ).toEqual(
        expect.objectContaining({ GH_TOKEN: githubExpression('github.token') }),
      );
    }
    // draft-state checks out nothing and runs no action, so it never runs a
    // file from the repository.
    expect(
      workflowSteps(workflow.jobs['draft-state'], 'draft-state').map(
        (step) => step.uses,
      ),
    ).toEqual([undefined]);
    expect(settingsRun).not.toContain('GITHUB_OUTPUT');
    expect(settingsRun).toContain('GH_TOKEN="$SETTINGS_TOKEN"');
    // An empty or multi-line token must stop the job rather than reach the CLI,
    // where an empty GH_TOKEN would silently downgrade to anonymous reads.
    expect(settingsRun).toContain('exit 1');
    expect(settingsRun).toContain(
      '[ -z "$SETTINGS_TOKEN" ] || [[ "$SETTINGS_TOKEN" == *$\'\\n\'* ]] || [[ "$SETTINGS_TOKEN" == *$\'\\r\'* ]]',
    );
    expect(installRun).toContain('standards_version=0.35.0');
    expect(installRun).toContain(
      'standards_sha=b91c9de3b14c501b5902179f0c7ebcf845f07108be95eb03875ce5b7f72aad5668610548bc4e468600cd4c6d37caa33882603cf83292546593387c472297b255',
    );
    expect(installRun).toContain('yaml_version=2.9.1');
    expect(installRun.match(/sha=[a-f0-9]{128}/gu)).toHaveLength(2);
    expect(installRun).toContain('sha512sum --check --quiet');
    expect(installRun).not.toContain('bun add');
    expect(settingsRun).not.toContain('SOPS_AGE_KEY');
  });

  it('rejects a full checkout or a hoisted quality-check skip seam', () => {
    const fullCheckoutWorkflow = structuredClone(
      parseWorkflow(STANDARDS_WORKFLOW),
    );
    const [fullCheckoutStep] = workflowSteps(
      fullCheckoutWorkflow.jobs['required-check'],
      'check',
    );
    if (fullCheckoutStep !== undefined) {
      fullCheckoutStep.with = undefined;
    }
    expect(() => assertSettingsTrustBoundary(fullCheckoutWorkflow)).toThrow();

    const hoistedSkipWorkflow = structuredClone(
      parseWorkflow(STANDARDS_WORKFLOW),
    );
    hoistedSkipWorkflow.env = { [SETTINGS_SKIP_ENVIRONMENT]: 'true' };
    expect(() => assertSettingsTrustBoundary(hoistedSkipWorkflow)).toThrow();
  });

  // The checker downloads a published release by its hash, so it can follow a
  // raised minimum only once that release exists: until then it trails the
  // minimum. Raise it to the minimum, with the new hash, after the release.
  it('pins the isolated settings checker no later than the sync workflow minimum', () => {
    const [, installStep] = assertSettingsTrustBoundary(
      parseWorkflow(STANDARDS_WORKFLOW),
    );
    const installRun = String(installStep?.run);
    const syncWorkflow = readFileSync(SYNC_WORKFLOW, 'utf8');
    const pinnedVersion =
      PINNED_STANDARDS_VERSION_PATTERN.exec(installRun)?.groups?.version;
    const minimumVersion =
      MINIMUM_STANDARDS_VERSION_PATTERN.exec(syncWorkflow)?.groups?.version;
    const sortable = (version = ''): string =>
      version
        .split('.')
        .map((part) => part.padStart(6, '0'))
        .join('.');

    expect(pinnedVersion).toBeDefined();
    expect(minimumVersion).toBeDefined();
    expect(sortable(pinnedVersion) <= sortable(minimumVersion)).toBe(true);
  });
});

describe('canonical standards workflow settings credential', () => {
  it('reads settings with the workflow token and no durable credential', () => {
    const workflow = readFileSync(STANDARDS_WORKFLOW, 'utf8');
    const [, , settingsStep] = assertSettingsTrustBoundary(
      parseWorkflow(STANDARDS_WORKFLOW),
    );
    const settingsRun = String(settingsStep?.run);

    // A probe against a private repository compared a broker App installation
    // token against a token holding exactly this job's grants across every read
    // the gate performs, and the answers were identical. Minting therefore adds
    // no visibility, so the gate must not decrypt the durable App key: doing so
    // would put the one credential every consumer keeps for the weekly sync
    // into a job that gains nothing from it.
    expect(settingsStep?.env).toEqual({
      SETTINGS_TOKEN: githubExpression('github.token'),
    });
    expect(workflow).not.toContain('sops-secret');
    expect(workflow).not.toContain('secrets/ci.yaml');
    expect(workflow).not.toContain('SOPS_AGE_KEY');
    // The pinned App token lint ignores are the one place the gate may name
    // the App token action.
    expect(
      [CLIENT_ID_LINT_IGNORE, APP_ID_LINT_IGNORE].reduce(
        (remaining, ignore) => remaining.replace(ignore, ''),
        workflow,
      ),
    ).not.toContain('create-github-app-token');
    // No silent degradation path: there is one credential, so a green result
    // never means "verified with something weaker than intended".
    expect(settingsRun).not.toContain('::warning::');
    expect(workflow).not.toMatch(WRITE_PERMISSION_INPUT);
  });

  it('grants label reads only to the check aggregator job', () => {
    const parsedWorkflow = parseYaml(
      readFileSync(STANDARDS_WORKFLOW, 'utf8'),
    ) as { readonly permissions?: unknown };
    const jobs = yamlJobs(STANDARDS_WORKFLOW);

    expect(parsedWorkflow.permissions).toEqual({ contents: 'read' });
    expect(jobs.quality.permissions).toBeUndefined();
    expect(jobs['required-check'].permissions).toEqual({
      contents: 'read',
      issues: 'read',
    });
    expect(jobs['github-settings']).toBeUndefined();
  });

  it('pins and verifies architecture-specific actionlint release assets', () => {
    const lintStep = yamlStep(STANDARDS_WORKFLOW, 'Lint workflows');
    expect(lintStep).toContain('version=1.7.12');
    expect(lintStep.match(/sha=[a-f0-9]{64}/gu)).toHaveLength(2);
    expect(lintStep).toMatch(ACTIONLINT_ASSET_PATTERN);
    expect(lintStep).toContain('sha256sum --check --quiet');
    expect(lintStep).not.toContain('download-actionlint.bash');
    expect(lintStep).not.toContain(' latest ');
  });

  it('ignores only the known App token false positives in workflow lint', () => {
    const lintStep = yamlStep(STANDARDS_WORKFLOW, 'Lint workflows');
    expect(lintStep.match(/-ignore\b.*$/gmu)).toEqual([
      `${CLIENT_ID_LINT_IGNORE} \\`,
      APP_ID_LINT_IGNORE,
    ]);
  });

  it('installs a version-pinned just for the canonical justfile gate tests', () => {
    const workflow = readFileSync(STANDARDS_WORKFLOW, 'utf8');
    expect(workflow).not.toContain('uses: extractions/setup-just');
    const install = yamlRunScript(STANDARDS_WORKFLOW, 'Install just');
    expect(install).toContain('version=1.58.0');
    expect(install.match(/sha=[a-f0-9]{64}/gu)).toHaveLength(2);
    expect(install).toContain('sha256sum --check --quiet');
  });
});

it('allows only trusted-publication caches in the approved contract', () => {
  expect(() =>
    assertQualityCacheContract(parseWorkflow(STANDARDS_WORKFLOW)),
  ).not.toThrow();
});

it('pins Node for quality tools that intentionally require it', () => {
  const workflow = parseWorkflow(STANDARDS_WORKFLOW);
  expect(qualityStep(workflow, 'Setup Node')).toEqual({
    name: 'Setup Node',
    if: BUN_PAYLOAD_CONDITION,
    uses: 'actions/setup-node@v7',
    with: { 'node-version': '26' },
  });
});

it('installs a pinned zstd on CodeBuild before the first Actions cache user', () => {
  const workflow = parseWorkflow(STANDARDS_WORKFLOW);
  const steps = workflowSteps(workflow.jobs.quality, 'quality');
  const zstdStep = qualityStep(workflow, ZSTD_INSTALL_STEP.name);
  expect(zstdStep).toEqual(ZSTD_INSTALL_STEP);
  // setup-bun caches its own binary through the same Actions cache client.
  const firstCacheUserIndex = steps.findIndex(
    (step) =>
      typeof step.uses === 'string' &&
      (step.uses.startsWith('actions/cache') ||
        step.uses.startsWith('oven-sh/setup-bun')),
  );
  expect(firstCacheUserIndex).toBeGreaterThan(steps.indexOf(zstdStep));
});

it('requires database resolution before dependency installation', () => {
  const mutations: ReadonlyArray<(workflow: ParsedWorkflow) => void> = [
    (workflow) => {
      const {
        jobs: { quality: qualityJob },
      } = workflow;
      const { steps } = qualityJob;
      if (!Array.isArray(steps)) {
        throw new Error('Quality job must contain a steps array');
      }
      qualityJob.steps = steps.filter(
        (step) =>
          typeof step !== 'object' ||
          step === null ||
          step.name !== DATABASE_RESOLVER_STEP_NAME,
      );
    },
    (workflow) =>
      moveQualityStepBefore(
        workflow,
        'Install dependencies',
        DATABASE_RESOLVER_STEP_NAME,
      ),
  ];

  for (const mutate of mutations) {
    const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
    mutate(workflow);
    expect(() => assertQualityCacheContract(workflow)).toThrow(
      'The quality workflow must resolve the database endpoint before installing dependencies',
    );
  }
});

describe('canonical standards workflow database resolver', () => {
  it.each([
    ['prefers the stable bridge gateway', '127.0.0.3', '127.0.0.3'],
    [
      'falls back to the service when the bridge gateway is unreachable',
      '127.0.0.4',
      '127.0.0.2',
    ],
  ])(
    'keeps shell-significant coordinates inert, encodes credentials, and %s',
    (_case, bridgeGateway, endpoint) => {
      const workflow = parseWorkflow(STANDARDS_WORKFLOW);
      const resolverStep = qualityStep(workflow, DATABASE_RESOLVER_STEP_NAME);
      expect(resolverStep.env).toEqual(DATABASE_RESOLVER_ENV);

      const fixture = mkTmp('standards-database-resolver-');
      write(
        fixture,
        'bin/docker',
        [
          '#!/bin/sh',
          'case "$1" in',
          '  ps)',
          '    [ "$#" -eq 5 ] || exit 1',
          '    [ "$2" = "--filter" ] || exit 1',
          '    [ "$3" = "ancestor=public.ecr.aws/docker/library/postgres:18-alpine" ] || exit 1',
          '    [ "$4" = "--format" ] || exit 1',
          '    [ "$5" = "{{.ID}}" ] || exit 1',
          "    printf '%s\\n' postgres-service",
          '    ;;',
          '  inspect)',
          "    printf '%s\\n' '127.0.0.2 127.0.0.2'",
          '    ;;',
          '  network)',
          `    printf '%s\\n' '${bridgeGateway}'`,
          '    ;;',
          '  *)',
          '    exit 1',
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      );
      write(fixture, 'bin/ip', '#!/bin/sh\nexit 0\n');
      write(
        fixture,
        'bin/timeout',
        [
          '#!/bin/sh',
          'for argument in "$@"; do',
          '  case "$argument" in',
          '    *127.0.0.1*|*127.0.0.2*|*127.0.0.3*)',
          '      exit 0',
          '      ;;',
          '  esac',
          'done',
          'exit 1',
          '',
        ].join('\n'),
      );
      chmodSync(join(fixture, 'bin/docker'), EXECUTABLE_MODE);
      chmodSync(join(fixture, 'bin/ip'), EXECUTABLE_MODE);
      chmodSync(join(fixture, 'bin/timeout'), EXECUTABLE_MODE);

      const environmentPath = join(fixture, 'github-env');
      const marker = join(fixture, 'command-substitution-ran');
      const user = 'app;printf unsafe';
      const password = ['p@ss:w%rd$(touch ', marker, ')'].join('');
      const database = 'app$(printf unsafe)';
      const result = runExecutable(
        'bash',
        fixture,
        [
          '-euo',
          'pipefail',
          '-c',
          yamlRunScript(STANDARDS_WORKFLOW, DATABASE_RESOLVER_STEP_NAME),
        ],
        {
          ...process.env,
          CI_POSTGRES_DB: database,
          CI_POSTGRES_PASSWORD: password,
          CI_POSTGRES_USER: user,
          CODEBUILD_BUILD_ID: 'codebuild-test',
          GITHUB_ENV: environmentPath,
          PATH: [join(fixture, 'bin'), process.env.PATH ?? ''].join(':'),
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`Database endpoint: ${endpoint}:5432\n`);
      const assignment = readFileSync(environmentPath, 'utf8');
      expect(assignment).toStartWith('DATABASE_URL=postgresql://');
      expect(assignment).toEndWith(`@${endpoint}:5432/${database}\n`);
      const url = new URL(assignment.trimEnd().slice('DATABASE_URL='.length));
      expect(url.host).toBe(`${endpoint}:5432`);
      expect(decodeURIComponent(url.username)).toBe(user);
      expect(decodeURIComponent(url.password)).toBe(password);
      expect(existsSync(marker)).toBe(false);
    },
  );
});

it.each([
  [
    'an app compiled with Turbopack',
    ['apps/web/.next/cache/turbopack/db'],
    0,
    true,
  ],
  ['only data caches', ['apps/web/.next/cache/fetch-cache/entry'], 0, false],
  ['no Next.js app', ['packages/ui/src/index.ts'], 0, false],
  [
    'a 511 MiB cache',
    ['apps/web/.next/cache/turbopack/db'],
    511 * 1024 ** 2,
    true,
  ],
  [
    'one byte over 512 MiB',
    ['apps/web/.next/cache/turbopack/db'],
    512 * 1024 ** 2 + 1,
    false,
  ],
  [
    'an 8 GiB sparse cache',
    ['apps/web/.next/cache/turbopack/db'],
    8 * 1024 ** 3,
    false,
  ],
  [
    'two individually small caches exceeding the combined budget',
    [
      'apps/web/.next/cache/turbopack/db',
      'apps/admin/.next/cache/turbopack/db',
    ],
    300 * 1024 ** 2,
    false,
  ],
])(
  'detects a publishable Next.js build cache with %s',
  (_case, files, cacheBytes, present) => {
    const fixture = mkTmp('next-cache-');
    for (const file of files) {
      write(fixture, file, '');
      truncateSync(join(fixture, file), cacheBytes);
    }
    const outputPath = join(fixture, 'github-output');
    // Non-interactive bash builds, such as Nix's default in the dev shell,
    // omit completion builtins, so the step must work without `compgen`.
    const result = runExecutable(
      'bash',
      fixture,
      [
        '-euo',
        'pipefail',
        '-c',
        `enable -n compgen 2>/dev/null || true\n${yamlRunScript(STANDARDS_WORKFLOW, NEXT_CACHE_DETECT_STEP)}`,
      ],
      { GITHUB_OUTPUT: outputPath },
    );
    expect(result.status).toBe(0);
    expect(readFileSync(outputPath, 'utf8')).toBe(`present=${present}\n`);
    expect(result.stdout.includes('::notice::')).toBe(
      cacheBytes * files.length > 512 * 1024 ** 2,
    );
    for (const file of files) {
      expect(statSync(join(fixture, file)).size).toBe(cacheBytes);
    }
  },
);

it('accepts semantically identical cache mappings in any key order', () => {
  const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
  qualityStep(workflow, 'Restore the Turbo cache').with = {
    key: TURBO_CACHE_KEY,
    path: '.turbo/cache',
    'restore-keys': `${TURBO_CACHE_RESTORE_PREFIX}\n`,
  };
  expect(() => assertQualityCacheContract(workflow)).not.toThrow();
});

it('rejects stale and untrusted cache action mutations', () => {
  const rejected = rejectedQualityCacheMutations([
    (workflow) => {
      qualityStep(workflow, 'Restore the Turbo cache').with = {
        path: '.turbo/other-cache',
        key: TURBO_CACHE_KEY,
        'restore-keys': `${TURBO_CACHE_RESTORE_PREFIX}\n`,
      };
    },
    (workflow) => {
      qualityStep(workflow, 'Restore the Turbo cache').with = {
        path: '.turbo/cache',
        key: `turbo-trusted-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}`,
        'restore-keys': `${TURBO_CACHE_RESTORE_PREFIX}\n`,
      };
    },
    (workflow) => {
      qualityStep(workflow, 'Save the Turbo cache').with = {
        path: '.turbo/cache',
        key: `turbo-trusted-v2-${githubExpression('runner.os')}-${githubExpression('runner.arch')}`,
      };
    },
    (workflow) => {
      qualityStep(workflow, 'Restore the Turbo cache').with = {
        path: '.turbo/cache',
        key: TURBO_CACHE_KEY,
        'restore-keys': `turbo-trusted-v2-${githubExpression('runner.os')}-`,
      };
    },
    (workflow) => {
      qualityStep(workflow, 'Save the Turbo cache').if = 'success()';
    },
    (workflow) => {
      // The pre-#257 shape: an unconditional prefix fallback lets a main run
      // publish a snapshot that accumulates every previous lock's packages.
      qualityStep(workflow, 'Restore the Bun package cache').with = {
        path: BUN_CACHE_PATH,
        key: BUN_CACHE_KEY,
        'restore-keys': `${BUN_CACHE_RESTORE_PREFIX}\n`,
      };
    },
    (workflow) => {
      // The inverted conditional: '' is falsy in Actions expressions, so this
      // form silently restores the fallback prefix on main as well.
      qualityStep(workflow, 'Restore the Bun package cache').with = {
        path: BUN_CACHE_PATH,
        key: BUN_CACHE_KEY,
        'restore-keys': githubExpression(
          "github.ref == 'refs/heads/main' && '' || format('bun-packages-v2-{0}-{1}-', runner.os, runner.arch)",
        ),
      };
    },
    (workflow) => {
      // An unconditional prefix fallback lets a Playwright downgrade publish
      // browser families the older CLI cannot identify or garbage-collect.
      qualityStep(workflow, 'Restore the Playwright browser cache').with = {
        path: PLAYWRIGHT_CACHE_PATH,
        key: PLAYWRIGHT_CACHE_KEY,
        'restore-keys': `${PLAYWRIGHT_CACHE_RESTORE_PREFIX}\n`,
      };
    },
    (workflow) => {
      // The inverted conditional restores the fallback on main because the
      // intended empty-string branch is falsy in Actions expressions.
      qualityStep(workflow, 'Restore the Playwright browser cache').with = {
        path: PLAYWRIGHT_CACHE_PATH,
        key: PLAYWRIGHT_CACHE_KEY,
        'restore-keys': githubExpression(
          "github.ref == 'refs/heads/main' && '' || format('playwright-v2-{0}-{1}-', runner.os, runner.arch)",
        ),
      };
    },
    (workflow) => {
      qualityStep(workflow, 'Restore the Turbo cache').uses =
        'actions/cache/restore@v4';
    },
    (workflow) => {
      qualityStep(workflow, 'Restore the Turbo cache').uses =
        'actions/cache@v4';
    },
    (workflow) => {
      qualityStep(workflow, 'Restore the Turbo cache').unexpected = true;
    },
    (workflow) => {
      moveQualityStepBefore(workflow, 'Check', 'Restore the Turbo cache');
    },
    (workflow) => {
      const qualityJob = workflow.jobs.quality;
      if (!Array.isArray(qualityJob.steps)) {
        throw new Error('Quality job must contain a steps array');
      }
      qualityJob.steps.push({
        name: 'Restore an executable cache',
        uses: 'actions/cache@v4',
        with: { path: '~/.cache/ms-playwright', key: 'unapproved' },
      });
    },
  ]);
  expect(rejected).toEqual(rejected.map(() => true));
});

it('rejects softened executable-cache boundaries and consumers', () => {
  const rejected = rejectedQualityCacheMutations([
    (workflow) => {
      qualityEnvironment(workflow).BUN_INSTALL_CACHE_DIR =
        '~/.bun/install/cache';
    },
    (workflow) => {
      qualityEnvironment(workflow).PLAYWRIGHT_BROWSERS_PATH =
        '~/.cache/ms-playwright';
    },
    (workflow) => {
      qualityStep(workflow, 'Install dependencies').run = 'bun install';
    },
    (workflow) => {
      qualityStep(workflow, 'Install dependencies')['continue-on-error'] = true;
    },
    (workflow) => {
      qualityStep(workflow, 'Install Playwright Chromium').run = 'echo skipped';
    },
    (workflow) => {
      qualityStep(workflow, 'Install Playwright Chromium').if = 'always()';
    },
    (workflow) => {
      qualityStep(workflow, 'Install Playwright Chromium')[
        'continue-on-error'
      ] = true;
    },
    (workflow) => {
      qualityStep(workflow, 'Check').run = 'bun run lint';
    },
    (workflow) => {
      qualityStep(workflow, 'Check')['continue-on-error'] = true;
    },
    (workflow) => {
      qualityStep(workflow, 'Check').if = 'always()';
    },
    (workflow) => {
      qualityStep(workflow, 'Check').if = "github.event_name == 'pull_request'";
    },
    (workflow) => {
      qualityStep(workflow, 'Prune the Turbo cache before save')[
        'continue-on-error'
      ] = true;
    },
    (workflow) => {
      qualityStep(workflow, 'Prune the Turbo cache before save').if =
        'success()';
    },
    (workflow) => {
      const pruneStep = qualityStep(
        workflow,
        'Prune the Turbo cache before save',
      );
      pruneStep.run = String(pruneStep.run).replace(
        'set -euo pipefail',
        'set +e',
      );
    },
    (workflow) => {
      const pruneStep = qualityStep(
        workflow,
        'Prune the Turbo cache before save',
      );
      pruneStep.run = String(pruneStep.run).replace(
        'set -euo pipefail\n',
        'set -euo pipefail\nset +e\nset +o pipefail\n',
      );
    },
    (workflow) => {
      const pruneStep = qualityStep(
        workflow,
        'Prune the Turbo cache before save',
      );
      pruneStep.run = String(pruneStep.run).replace(
        'xargs -r rm -f --',
        'xargs -r rm -f -- || true',
      );
    },
    (workflow) => {
      const pruneStep = qualityStep(
        workflow,
        'Prune the Turbo cache before save',
      );
      pruneStep.run = String(pruneStep.run).replace(
        'set -euo pipefail\n',
        "set -euo pipefail\ntrap 'exit 0' ERR\n",
      );
    },
    (workflow) => {
      moveQualityStepBefore(workflow, 'Save the Bun package cache', 'Check');
    },
    (workflow) => {
      moveQualityStepBefore(
        workflow,
        'Save the Playwright browser cache',
        'Check',
      );
    },
    (workflow) => {
      moveQualityStepBefore(
        workflow,
        'Prune the Turbo cache before save',
        'Check',
      );
    },
    (workflow) => {
      moveQualityStepBefore(
        workflow,
        'Save the Turbo cache',
        'Prune the Turbo cache before save',
      );
    },
  ]);
  expect(rejected).toEqual(rejected.map(() => true));
});

describe('canonical standards workflow Nix gate', () => {
  it('derives every native Nix job from validated metadata at the tested commit', () => {
    const jobs = yamlJobs(STANDARDS_WORKFLOW);
    const discoveryJob = jobs['nix-discovery'];
    const nixJob = jobs.nix;
    const checkSteps = jobs['required-check'].steps as ReadonlyArray<
      Readonly<Record<string, unknown>>
    >;
    const aggregateStep = checkSteps.find(
      (step) => step.name === 'Require all standards gates',
    );

    expect(discoveryJob.if).toBe(
      `${SOURCE_REPOSITORY_CONDITION} && ${GATE_RUN_CONDITION}`,
    );
    expect(discoveryJob.needs).toEqual(['reuse', 'draft-state']);
    expect(nixJob.if).toBe(
      `${SOURCE_REPOSITORY_CONDITION} && !cancelled() && needs.nix-discovery.result == 'success'`,
    );
    expect(aggregateStep?.env).toEqual(
      expect.objectContaining({
        IS_SOURCE_REPOSITORY: githubExpression(SOURCE_REPOSITORY_CONDITION),
      }),
    );
    expect(discoveryJob['runs-on']).toBe(CODEBUILD_RUNNER);
    expect(discoveryJob['timeout-minutes']).toBe(CODEBUILD_JOB_TIMEOUT_MINUTES);
    expect(discoveryJob.outputs).toEqual({
      matrix: githubExpression('steps.matrix.outputs.matrix'),
    });
    expect(nixJob['runs-on']).toBe(githubMatrixExpression('runner'));
    expect(nixJob.needs).toBe('nix-discovery');
    expect(nixJob.strategy).toEqual({
      'fail-fast': false,
      matrix: githubExpression('fromJSON(needs.nix-discovery.outputs.matrix)'),
    });
    for (const job of [discoveryJob, nixJob]) {
      expect(job.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Checkout',
            with: { ref: githubExpression('github.sha') },
          }),
        ]),
      );
    }
  });

  it('emits a native runner for each system the Bun archive table pins', () => {
    const { output, result } = runNixDiscovery({
      archives: readFileSync(BUN_ARCHIVES, 'utf8'),
      filter: readFileSync(NIX_SYSTEM_MATRIX_FILTER, 'utf8'),
      manifest: readFileSync(ROOT_MANIFEST, 'utf8'),
    });

    expect(result.status).toBe(0);
    expect(output).toBe(
      'matrix={"include":[{"runner":"ubuntu-24.04-arm","system":"aarch64-linux"},{"runner":"ubuntu-24.04","system":"x86_64-linux"}]}\n',
    );
  });

  it('fails discovery when the Punktlandung matrix filter is missing', () => {
    const { output, result } = runNixDiscovery({
      archives: readFileSync(BUN_ARCHIVES, 'utf8'),
      filter: undefined,
      manifest: readFileSync(ROOT_MANIFEST, 'utf8'),
    });

    expect(result.status).not.toBe(0);
    expect(output).toBe('');
    expect(result.stderr).toContain('nix/bun-system-matrix.jq');
  });

  it.each([
    ['a missing archive table', undefined, FIXTURE_MANIFEST],
    ['an invalid archive table', 'not json', FIXTURE_MANIFEST],
    ['no archives for the pinned Bun', '{}', FIXTURE_MANIFEST],
    ['an empty system set', '{"9.9.9":{}}', FIXTURE_MANIFEST],
    [
      'a system without a native runner',
      `{"9.9.9":{"riscv64-linux":${FIXTURE_ARCHIVE}}}`,
      FIXTURE_MANIFEST,
    ],
    [
      'a missing manifest',
      `{"9.9.9":{"x86_64-linux":${FIXTURE_ARCHIVE}}}`,
      undefined,
    ],
    [
      'an inexact packageManager',
      `{"9.9.9":{"x86_64-linux":${FIXTURE_ARCHIVE}}}`,
      '{"packageManager":"bun@^9.9.9"}',
    ],
  ])('fails discovery for %s', (_label, archives, manifest) => {
    const { output, result } = runNixDiscovery({
      archives,
      filter: readFileSync(NIX_SYSTEM_MATRIX_FILTER, 'utf8'),
      manifest,
    });

    expect(result.status).not.toBe(0);
    expect(output).toBe('');
  });
});

describe('canonical standards workflow Nix steps', () => {
  const nixSteps = (): ReadonlyArray<Readonly<Record<string, unknown>>> =>
    yamlJobs(STANDARDS_WORKFLOW).nix.steps as ReadonlyArray<
      Readonly<Record<string, unknown>>
    >;

  it('builds every Nix check on each native runner', () => {
    expect(nixSteps()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Install Nix',
          uses: 'cachix/install-nix-action@v32',
          with: {
            extra_nix_config: githubExpression(
              "matrix.system == 'x86_64-linux' && 'system-features = nixos-test benchmark big-parallel kvm' || ''",
            ),
          },
        }),
        expect.objectContaining({
          name: 'Test Nix systems',
          run: 'bash nix/bun-systems.test.sh',
        }),
        expect.objectContaining({
          name: 'Build Nix check',
          run: `nix build ".#checks.${githubMatrixExpression('system')}.standards-cli" ".#checks.${githubMatrixExpression('system')}.package-source" -L`,
        }),
        expect.objectContaining({
          name: 'Build app-release check',
          run: `nix build ".#checks.${githubMatrixExpression('system')}.app-release" -L`,
        }),
      ]),
    );
  });

  it('builds the packages and their source check in a repository that packages a CLI', () => {
    const steps = yamlJobs(STANDARDS_WORKFLOW).quality.steps as ReadonlyArray<
      Readonly<Record<string, unknown>>
    >;
    const nixStepNames = steps
      .filter((step) => String(step.uses ?? step.run).includes('nix'))
      .map((step) => step.name);

    expect(nixStepNames).toEqual([
      'Install Nix for the package checks',
      'Build the Nix packages and their source check',
    ]);
    for (const name of nixStepNames) {
      expect(steps.find((step) => step.name === name)?.if).toBe(
        onBunPayload("hashFiles('nix/package.nix') != ''"),
      );
    }
  });

  it('runs the app-release VM test only where the runner provides KVM', () => {
    const vmSteps = nixSteps().filter(
      (step) =>
        typeof step.run === 'string' && step.run.includes('app-release-vm'),
    );

    expect(vmSteps).toEqual([
      {
        name: 'Run app-release VM test',
        if: "matrix.system == 'x86_64-linux' && steps.vm-test.outputs.selected != 'false'",
        run: 'nix build ".#checks.x86_64-linux.app-release-vm" -L',
      },
    ]);
  });
});

describe('canonical standards workflow Nix aggregation', () => {
  const needsResults = ['success', 'failure', 'cancelled', 'skipped'] as const;
  // These cases cover runs that did not reuse a pull-request result; the reuse
  // suite owns the reuse inputs.
  const runAggregate = (
    aggregateScript: string,
    results: Readonly<Record<string, string>>,
  ): number =>
    runExecutable(
      'bash',
      ACTUAL_UPSTREAM,
      ['-euo', 'pipefail', '-c', aggregateScript],
      {
        EVENT_NAME: 'pull_request',
        REUSE_PROVEN: '',
        REUSE_RESULT: 'skipped',
        ...results,
      },
    ).status;

  it('requires the exact repository-mode result across every Nix needs outcome', () => {
    const jobs = yamlJobs(STANDARDS_WORKFLOW);
    const aggregateScript = yamlRunScript(
      STANDARDS_WORKFLOW,
      'Require all standards gates',
    );

    expect(jobs['required-check'].if).toBe(
      "always() && (!github.event.pull_request.draft || needs.draft-state.outputs.gate == 'true')",
    );
    expect(jobs['required-check'].needs).toEqual([
      'reuse',
      'draft-state',
      'quality',
      'nix-discovery',
      'nix',
    ]);

    for (const [isSourceRepository, expectedNixResult] of [
      ['true', 'success'],
      ['false', 'skipped'],
    ] as const) {
      for (const nixDiscoveryResult of needsResults) {
        for (const nixResult of needsResults) {
          const status = runAggregate(aggregateScript, {
            IS_SOURCE_REPOSITORY: isSourceRepository,
            NIX_DISCOVERY_RESULT: nixDiscoveryResult,
            NIX_RESULT: nixResult,
            QUALITY_RESULT: 'success',
          });
          const expectedStatus =
            nixDiscoveryResult === expectedNixResult &&
            nixResult === expectedNixResult
              ? 0
              : 1;

          expect(status).toBe(expectedStatus);
        }
      }
    }
  });

  it('rejects mixed-case and otherwise unexpected repository modes', () => {
    const aggregateScript = yamlRunScript(
      STANDARDS_WORKFLOW,
      'Require all standards gates',
    );

    for (const isSourceRepository of ['True', 'FALSE', 'unexpected']) {
      for (const nixDiscoveryResult of needsResults) {
        for (const nixResult of needsResults) {
          expect(
            runAggregate(aggregateScript, {
              IS_SOURCE_REPOSITORY: isSourceRepository,
              NIX_DISCOVERY_RESULT: nixDiscoveryResult,
              NIX_RESULT: nixResult,
              QUALITY_RESULT: 'success',
            }),
          ).not.toBe(0);
        }
      }
    }
  });
});

describe('canonical workflow runner merge-time ratchets', () => {
  it('routes exactly the compatible canonical jobs through the configured project', () => {
    const {
      configurableRunnerJobs,
      configurableRunnerOccurrences,
      fixedRunnerJobDefinitions,
      fixedRunnerJobs,
      workflowPaths,
    } = inspectCanonicalWorkflowRunnerBoundaries(ACTUAL_UPSTREAM);
    expect(workflowPaths.toSorted()).toEqual([
      '.github/workflows/pr-preview-build.yml',
      '.github/workflows/pr-preview-deploy.yml',
      '.github/workflows/standards-auto-merge.yml',
      '.github/workflows/standards-sync.yml',
      '.github/workflows/standards.yml',
    ]);

    expect(configurableRunnerJobs).toEqual(CONFIGURABLE_RUNNER_CONTRACTS);
    expect(() =>
      assertQualityRunnerContract(parseWorkflow(STANDARDS_WORKFLOW)),
    ).not.toThrow();
    expect(fixedRunnerJobs).toEqual({
      '.github/workflows/standards.yml:nix': githubMatrixExpression('runner'),
    });
    expect(() =>
      assertFixedRunnerJobsDoNotUseConfigurableRunner(
        fixedRunnerJobDefinitions,
      ),
    ).not.toThrow();
    expect(configurableRunnerOccurrences).toBe(
      CONFIGURABLE_RUNNER_VARIABLE_OCCURRENCES,
    );
  });
});

describe('canonical quality runner merge-time ratchet', () => {
  it('rejects runner precedence, CodeBuild label, and timeout mutations', () => {
    const runnerMutations = [
      githubExpression(
        "vars.CI_RUNNER || vars.CI_CODEBUILD_PROJECT != '' && format('codebuild-{0}-{1}-{2}', vars.CI_CODEBUILD_PROJECT, github.run_id, github.run_attempt) || 'ubuntu-latest'",
      ),
      githubExpression(
        "vars.CI_CODEBUILD_PROJECT != '' && format('codebuild-{1}-{0}-{2}', vars.CI_CODEBUILD_PROJECT, github.run_id, github.run_attempt) || vars.CI_RUNNER || 'ubuntu-latest'",
      ),
      githubExpression(
        "vars.CI_CODEBUILD_PROJECT != '' && format('codebuild-{0}-{1}-{2}-{3}', vars.CI_CODEBUILD_PROJECT, github.run_id, github.run_attempt, vars.CI_CODEBUILD_QUALITY_SIZE) || vars.CI_RUNNER || 'ubuntu-latest'",
      ),
    ];
    const mutations: ReadonlyArray<(workflow: ParsedWorkflow) => void> = [
      ...runnerMutations.map((runner) => (workflow: ParsedWorkflow): void => {
        workflow.jobs.quality['runs-on'] = runner;
      }),
      (workflow) => {
        workflow.jobs.quality['timeout-minutes'] =
          GITHUB_DEFAULT_JOB_TIMEOUT_MINUTES;
      },
    ];

    for (const mutate of mutations) {
      const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
      mutate(workflow);
      expect(() => assertQualityRunnerContract(workflow)).toThrow(
        'The quality job must use the approved runner precedence, CodeBuild label, and timeout',
      );
    }
  });
});

describe('canonical configurable runner merge-time ratchet', () => {
  it('rejects moving any compatible canonical job off CodeBuild', () => {
    for (const [id, contract] of Object.entries(
      CONFIGURABLE_RUNNER_CONTRACTS,
    )) {
      const fixture = canonicalFixtureWithRunnerMutation(id, contract.runner);
      expect(
        inspectCanonicalWorkflowRunnerBoundaries(fixture)
          .configurableRunnerJobs,
      ).not.toEqual(CONFIGURABLE_RUNNER_CONTRACTS);
    }
  });

  it('rejects configurable runners in manifest-owned .yaml workflows', () => {
    const fixture = mkTmp('canonical-yaml-runner-boundary-');
    writeSyncManifest(fixture, 'github:davidvornholt/standards', [
      '.github/workflows/additional-check.yaml',
    ]);
    // Two violating jobs, so one run must name both: a first-match report would
    // cost a maintainer one fix-and-rerun cycle per offending job.
    write(
      fixture,
      '.github/workflows/additional-check.yaml',
      [
        'on:',
        '  push:',
        'jobs:',
        '  quality:',
        `    runs-on: ${githubExpression("vars.CI_CODEBUILD_PROJECT || 'ubuntu-latest'")}`,
        '    steps:',
        '      - run: echo additional-check',
        '  additional-verify:',
        `    runs-on: ${githubExpression("vars.CI_RUNNER || 'ubuntu-latest'")}`,
        '    steps:',
        '      - run: echo additional-verify',
        '',
      ].join('\n'),
    );

    const inspection = inspectCanonicalWorkflowRunnerBoundaries(fixture);

    expect(inspection.workflowPaths).toEqual([
      '.github/workflows/additional-check.yaml',
    ]);
    expect(() =>
      assertFixedRunnerJobsDoNotUseConfigurableRunner(
        inspection.fixedRunnerJobDefinitions,
      ),
    ).toThrow(
      'Jobs outside the approved compatible set select a configurable runner: .github/workflows/additional-check.yaml:quality, .github/workflows/additional-check.yaml:additional-verify.',
    );
  });
});

describe('canonical SOPS secret action wiring', () => {
  it('serves workflows that can safely execute the checked-out local action', () => {
    const action = readFileSync(SOPS_ACTION, 'utf8');
    const canonicalActionPath = '.github/actions/sops-secret/action.yml';
    const appReleasePath = '.github/actions/app-release/release.sh';
    const productionFiles = readProductionGithubFiles();
    const sopsInstallers = productionFiles
      .filter(({ content }) => content.match(SOPS_RELEASE_URL) !== null)
      .map(({ path }) => path)
      .sort((left, right) => left.localeCompare(right));
    const appRelease =
      productionFiles.find(({ path }) => path === appReleasePath)?.content ??
      '';
    // The settings gate is deliberately absent: it resolves no SOPS secret, so
    // it must not check out or execute the resolver either.
    const localActionWorkflows = [
      readFileSync(SYNC_WORKFLOW, 'utf8'),
      readFileSync(AUTO_MERGE_WORKFLOW, 'utf8'),
    ];
    expect(action.match(SOPS_VERSION_ASSIGNMENT)).toHaveLength(1);
    expect(action.match(SOPS_CHECKSUM_ASSIGNMENT)).toHaveLength(2);
    // The action owns the SOPS pin. A workflow that installs SOPS itself is a
    // second copy of this file's release URL and checksums, which is exactly
    // the drift the resolver exists to prevent. The one exception is the
    // app-release action: it must stay self-contained, because a relative
    // `uses:` inside a composite action resolves against the caller's
    // workspace, where a consumer may keep a different sops-secret. So its
    // copy must carry exactly this pin.
    expect(sopsInstallers).toEqual([appReleasePath, canonicalActionPath]);
    expect(appRelease.match(SOPS_VERSION_ASSIGNMENT)).toEqual(
      action.match(SOPS_VERSION_ASSIGNMENT),
    );
    expect(appRelease.match(SOPS_ARCHITECTURE_PIN)).toEqual(
      action.match(SOPS_ARCHITECTURE_PIN),
    );
    expect(action.match(SOPS_ARCHITECTURE_PIN)).toHaveLength(2);
    for (const workflow of localActionWorkflows) {
      expect(workflow).toContain('uses: ./.github/actions/sops-secret');
    }
    expect(
      manifestPaths(join(ACTUAL_UPSTREAM, 'sync-standards.json')),
    ).toContain('.github/actions/sops-secret');
  });
});

describe('standards sync workflow ordering', () => {
  it('detects a clean mirror without opening a pull request', () => {
    const fixture = mkTmp('sync-clean-');
    const outputPath = join(mkTmp('sync-output-'), 'github-output');
    expect(runExecutable('git', fixture, ['init', '--quiet']).status).toBe(0);
    expect(
      runExecutable('git', fixture, [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'base',
      ]).status,
    ).toBe(0);
    expect(
      runExecutable('git', fixture, [
        'update-ref',
        'refs/remotes/origin/main',
        'HEAD',
      ]).status,
    ).toBe(0);

    const result = runExecutable(
      'bash',
      fixture,
      ['-euo', 'pipefail', '-c', workflowRunScript('Detect mirror changes')],
      { GITHUB_OUTPUT: outputPath, SYNC_BASE_REF: 'main' },
    );

    expect(result.status).toBe(0);
    expect(readFileSync(outputPath, 'utf8')).toBe('changed=false\n');
    expect(result.stdout).toContain('Already in sync');
  });

  it('resolves broker credentials through the trusted action before sync and never executes post-sync action content', () => {
    const jobs = yamlJobs(SYNC_WORKFLOW);
    const { steps } = jobs.sync;
    if (!Array.isArray(steps)) {
      throw new Error('Standards sync job must contain steps');
    }
    const stepNames = steps.map((step) =>
      typeof step === 'object' && step !== null && 'name' in step
        ? step.name
        : null,
    );
    const resolveClientIdIndex = stepNames.indexOf(
      'Resolve broker App client ID',
    );
    const resolvePrivateKeyIndex = stepNames.indexOf(
      'Resolve broker App private key',
    );
    const mintIndex = stepNames.indexOf('Mint current-repository PR token');
    const syncIndex = stepNames.indexOf('Sync canonical files from upstream');
    const lockIndex = stepNames.indexOf('Refresh consumer lockfile');
    const detectIndex = stepNames.indexOf('Detect mirror changes');
    const localActionIndexes = steps.flatMap((step, index) =>
      typeof step === 'object' &&
      step !== null &&
      'uses' in step &&
      step.uses === './.github/actions/sops-secret'
        ? [index]
        : [],
    );
    expect(resolveClientIdIndex).toBeGreaterThan(-1);
    expect(resolvePrivateKeyIndex).toBeGreaterThan(resolveClientIdIndex);
    expect(mintIndex).toBeGreaterThan(resolvePrivateKeyIndex);
    expect(syncIndex).toBeGreaterThan(mintIndex);
    expect(lockIndex).toBeGreaterThan(syncIndex);
    expect(detectIndex).toBeGreaterThan(lockIndex);
    expect(yamlStep(SYNC_WORKFLOW, 'Refresh consumer lockfile')).toContain(
      'run: bun install --lockfile-only --ignore-scripts',
    );
    expect(localActionIndexes).toEqual([
      resolveClientIdIndex,
      resolvePrivateKeyIndex,
    ]);
    expect(localActionIndexes.every((index) => index < syncIndex)).toBe(true);
  });
});

describe('standards sync workflow policy', () => {
  const runPolicyPreflight = (
    policy: string | undefined,
    legacy: Readonly<Record<string, string>> = {},
  ): { result: RunResult; output: string } => {
    const fixture = mkTmp('sync-policy-');
    if (policy !== undefined) {
      write(fixture, 'sync-standards.local.json', policy);
    }
    const outputPath = join(fixture, 'github-output');
    const result = runExecutable(
      'bash',
      fixture,
      ['-euo', 'pipefail', '-c', workflowRunScript('Read sync policy')],
      { GITHUB_OUTPUT: outputPath, ...legacy },
    );
    return {
      result,
      output: existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '',
    };
  };

  it('uses defaults when the policy is absent and ignores legacy variables', () => {
    const { result, output } = runPolicyPreflight(undefined, {
      STANDARDS_AUTO_SYNC: 'false',
      STANDARDS_SYNC_REF: 'v0.6.0',
    });

    expect(result.status).toBe(0);
    expect(output).toContain('auto-sync=true');
    expect(output).toContain('payload=bun');
    expect(output).toContain('present=false');
    expect(output).toContain('ref=\n');
    expect(readFileSync(SYNC_WORKFLOW, 'utf8')).not.toContain(
      'STANDARDS_AUTO_SYNC',
    );
    expect(readFileSync(SYNC_WORKFLOW, 'utf8')).not.toContain(
      'STANDARDS_SYNC_REF',
    );
  });

  it('emits a validated scheduled-run opt-out and pin next to add-ons', () => {
    const { result, output } = runPolicyPreflight(
      '{ "addons": ["pr-preview"], "autoSync": false, "ref": "v0.7.0" }\n',
    );

    expect(result.status).toBe(0);
    expect(output).toContain('auto-sync=false');
    expect(output).toContain('payload=bun');
    expect(output).toContain('present=true');
    expect(output).toContain('ref=v0.7.0');
  });

  it('emits the core payload', () => {
    const { result, output } = runPolicyPreflight('{ "payload": "core" }\n');

    expect(result.status).toBe(0);
    expect(output).toContain('payload=core');
  });

  it.each([
    ['malformed JSON', 'not json'],
    ['a null root', 'null'],
    ['an array root', '[]'],
    ['a wrong autoSync type', '{ "autoSync": "false" }'],
    ['a numeric autoSync', '{ "autoSync": 0 }'],
    ['a wrong ref type', '{ "ref": 1 }'],
    ['an empty ref', '{ "ref": "" }'],
    ['a newline in ref', '{ "ref": "main\\npresent=false" }'],
    ['a carriage return in ref', '{ "ref": "main\\rpresent=false" }'],
    ['an unknown payload', '{ "payload": "rust" }'],
    ['a non-string payload', '{ "payload": 1 }'],
    ['an unsupported field', '{ "branch": "stable" }'],
    ['a string addons', '{ "addons": "pr-preview" }'],
    ['an invalid add-on name', '{ "addons": ["PR preview"] }'],
    ['a repeated add-on', '{ "addons": ["pr-preview", "pr-preview"] }'],
  ])('fails closed for %s', (_label, policy) => {
    const { result, output } = runPolicyPreflight(policy);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain(
      'sync-standards.local.json must be an object',
    );
    expect(output).toBe('');
  });

  // A lower minor that sorts after the minimum as text, a prerelease of the
  // minimum, the adjacent minor 0.34.0, which reads the payload manifest but
  // not the split Dependabot config, and 0.21.0, which can't read the payload
  // manifest, cover the SemVer gate and the version comparison.
  it.each(['0.4.0', '0.35.0-beta.1', '0.34.0', '0.21.0'])(
    'rejects installed CLI version %s without a policy file',
    (version) => {
      const result = runWorkflowVersionGuard(version);
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain('::error::');
    },
  );

  it('makes the 0.35.0 guard unconditional', () => {
    const workflow = readFileSync(SYNC_WORKFLOW, 'utf8');
    expect(workflow).toContain('MINIMUM_STANDARDS_VERSION: "0.35.0"');
    expect(workflow).not.toContain(
      "if: needs.policy.outputs.present == 'true'",
    );
  });

  it.each(['0.35.0', '0.35.1', '1.0.0'])(
    'accepts installed CLI version %s without a policy file',
    (version) => {
      expect(runWorkflowVersionGuard(version).status).toBe(0);
    },
  );
});

describe('standards sync workflow trigger policy', () => {
  it('allows only the weekly schedule trigger', () => {
    expect(workflowTriggerNames(SYNC_WORKFLOW)).toEqual(['schedule']);
  });
});

describe('github', () => {
  it('fails when the canonical declaration is missing', () => {
    const { consumer } = initConsumer(buildUpstream());
    const result = run(consumer, ['github', '--dir', consumer]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('.github/settings.json not found');
  });
});

describe('github workflow skip seam', () => {
  const EmptySeam = JSON.stringify({ repository: {}, rulesets: [] });
  const Canonical = JSON.stringify({
    repository: { allow_auto_merge: true },
    rulesets: [
      JSON.parse(
        '{"name":"Protect main","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"bypass_actors":[]}',
      ) as Readonly<Record<string, unknown>>,
    ],
  });

  it('skips the duplicated live check only for the canonical workflow value', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, '.github/settings.json', Canonical);
    write(consumer, '.github/settings.local.json', EmptySeam);
    const result = runExecutable(
      'bun',
      consumer,
      [ENGINE, 'check', '--dir', consumer],
      { STANDARDS_SKIP_GITHUB_CHECK: 'true' },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'live settings check skipped because STANDARDS_SKIP_GITHUB_CHECK=true',
    );
  });

  it('skips the live check without an origin only when automatic sync is off', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, '.github/settings.json', Canonical);
    write(consumer, '.github/settings.local.json', EmptySeam);
    const automated = run(consumer, ['check', '--dir', consumer]);
    write(consumer, 'sync-standards.local.json', '{ "autoSync": false }\n');
    const manual = run(consumer, ['check', '--dir', consumer]);
    const explicit = run(consumer, ['github', '--check', '--dir', consumer]);
    // An origin the GitHub check can't parse must not count as no origin.
    runExecutable('git', consumer, [
      'remote',
      'add',
      'origin',
      'ssh://git@github.com:22/davidvornholt/standards.git',
    ]);
    const unparsed = run(consumer, ['check', '--dir', consumer]);
    expect(unparsed.status).toBe(1);
    expect(unparsed.stdout).not.toContain('live settings check skipped');
    expect(automated.status).toBe(1);
    expect(automated.stderr).toContain(
      'cannot determine the GitHub repository from the origin remote',
    );
    expect(manual.status).toBe(0);
    expect(manual.stdout).toContain(
      'live settings check skipped because automatic sync is off and the repository has no origin remote',
    );
    expect(explicit.status).toBe(1);
    expect(explicit.stderr).toContain(
      'cannot determine the GitHub repository from the origin remote',
    );
  });

  it('applies the workflow skip seam to explicit github checks but not apply', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, '.github/settings.json', Canonical);
    write(consumer, '.github/settings.local.json', EmptySeam);
    const check = runExecutable(
      'bun',
      consumer,
      [ENGINE, 'github', '--check', '--dir', consumer],
      { STANDARDS_SKIP_GITHUB_CHECK: 'true' },
    );
    const apply = runExecutable(
      'bun',
      consumer,
      [ENGINE, 'github', '--apply', '--dir', consumer],
      { STANDARDS_SKIP_GITHUB_CHECK: 'true' },
    );
    expect(check.status).toBe(0);
    expect(check.stdout).toContain(
      'live settings check skipped because STANDARDS_SKIP_GITHUB_CHECK=true',
    );
    expect(apply.status).toBe(1);
    expect(apply.stderr).toContain(
      'cannot determine the GitHub repository from the origin remote',
    );
  });
});

describe('github configuration validation', () => {
  const EmptySeam = JSON.stringify({ repository: {}, rulesets: [] });
  const Canonical = JSON.stringify({
    repository: { allow_auto_merge: true },
    rulesets: [
      JSON.parse(
        '{"name":"Protect main","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"bypass_actors":[]}',
      ) as Readonly<Record<string, unknown>>,
    ],
  });

  it('does not skip for a truthy-looking value other than exact true', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, '.github/settings.json', Canonical);
    write(consumer, '.github/settings.local.json', EmptySeam);
    const result = runExecutable(
      'bun',
      consumer,
      [ENGINE, 'github', '--check', '--dir', consumer],
      { STANDARDS_SKIP_GITHUB_CHECK: 'TRUE' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'cannot determine the GitHub repository from the origin remote',
    );
  });

  it('doctor requires the local seam once the declaration is synced', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, '.github/settings.json', Canonical);
    const result = run(consumer, ['doctor', '--dir', consumer]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('.github/settings.local.json must exist');
  });

  it('doctor rejects a seam that overrides canonical values', () => {
    const { consumer } = initConsumer(buildUpstream());
    write(consumer, '.github/settings.json', Canonical);
    write(
      consumer,
      '.github/settings.local.json',
      JSON.stringify({
        repository: { allow_auto_merge: false },
        rulesets: [{ name: 'Protect main' }],
      }),
    );
    const result = run(consumer, ['doctor', '--dir', consumer]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'repository."allow_auto_merge" would override a canonical value',
    );
    expect(result.stderr).toContain(
      'ruleset "Protect main" collides with a canonical ruleset',
    );
  });
});

describe('invalid invocations', () => {
  const DIR = '<consumer>';

  it.each([
    {
      args: ['structure', '--profile', 'strict'],
      messages: ['--profile must be "consumer" or "source"'],
    },
    {
      args: ['doctor', '--profile', 'source'],
      messages: ['--profile is only valid with the structure command'],
    },
    {
      args: ['check', '--ref', 'v1', '--dir', DIR],
      messages: ['--ref is only valid with the init and sync commands'],
    },
    {
      args: ['sync', '--apply', '--dir', DIR],
      messages: ['--apply is only valid with the github command'],
    },
    {
      args: ['github', '--check', '--apply', '--dir', DIR],
      messages: ['github accepts exactly one of --check or --apply'],
    },
    {
      args: ['sync', '--check', '--dir', DIR],
      messages: ['--check is only valid with the github and agents commands'],
    },
    {
      args: ['sync', '--write', '--dir', DIR],
      messages: ['--write is only valid with the agents command'],
    },
    {
      args: ['dependabot', '--dir', DIR],
      messages: ['Unknown command'],
    },
    {
      args: ['--dir', DIR],
      messages: ['a command is required', 'Usage: standards <command>'],
    },
    { args: ['bogus', '--dir', DIR], messages: ['Unknown command'] },
  ])('rejects $args', ({ args, messages }) => {
    const consumer = mkTmp('sync-cons-');
    const result = run(
      consumer,
      args.map((arg) => (arg === DIR ? consumer : arg)),
    );
    expect(result.status).toBe(1);
    for (const message of messages) {
      expect(result.stderr).toContain(message);
    }
  });
});

describe('help', () => {
  it('prints usage and exits 0 for help, --help, and -h', () => {
    const consumer = mkTmp('sync-cons-');
    for (const spelling of ['help', '--help', '-h']) {
      const result = run(consumer, [spelling]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Usage: standards <command>');
      expect(result.stdout).toContain('remote Git/GitHub sources only');
    }
  });
});

describe('unknown command', () => {
  it('does not treat inherited object keys as command families', () => {
    const consumer = mkTmp('sync-cons-');
    for (const command of ['constructor', 'toString', '__proto__']) {
      const result = run(consumer, [command]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Unknown command');
    }
  });
});

describe('path safety', () => {
  it('rejects managed paths that escape the source repository', () => {
    const up = buildUpstream(['../outside']);
    const consumer = mkTmp('sync-cons-');
    const result = run(consumer, ['init', '--from', up, '--dir', consumer]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '"payloads.bun.paths" entry must be a normalized repository-relative path',
    );
  });

  it('refuses to read or write the Dependabot config through a symlink', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    const outside = mkTmp('sync-outside-');
    const owned = `${DEPENDABOT_HEAD}${OWN_UPDATES}`;
    write(outside, 'owned.yml', owned);
    rmSync(join(consumer, DEPENDABOT));
    symlinkSync(join(outside, 'owned.yml'), join(consumer, DEPENDABOT));

    for (const extra of [['--dry-run'], []]) {
      const result = sync(up, consumer, extra);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `${DEPENDABOT} is a symlink; replace it with a regular file`,
      );
    }
    expect(read(outside, 'owned.yml')).toBe(owned);
  });

  it('refuses to write the Dependabot config below a symlinked .github', () => {
    const up = buildUpstream();
    const { consumer } = initConsumer(up);
    const outside = join(mkTmp('sync-outside-'), 'github');
    renameSync(join(consumer, '.github'), outside);
    const owned = `${DEPENDABOT_HEAD}${OWN_UPDATES}`;
    write(outside, 'dependabot.yml', owned);
    symlinkSync(outside, join(consumer, '.github'));

    const result = sync(up, consumer);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${DEPENDABOT} is below the symlink .github`,
    );
    expect(read(outside, 'dependabot.yml')).toBe(owned);
  });
});

describe('cache discovery regression cases', () => {
  it.each([
    'Actions/cache/restore@v6',
    'ACTIONS/CACHE@v6',
    './.github/actions/cache-wrapper',
  ])('rejects an unapproved cache or local wrapper %s', (uses) => {
    const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
    workflow.jobs.quality.steps = [
      ...workflowSteps(workflow.jobs.quality, 'quality'),
      { uses, with: { path: '~/.bun/install/cache', key: 'unsafe' } },
    ];
    expect(() => assertQualityCacheContract(workflow)).toThrow();
  });
});

it('rejects shell-local settings bypasses and repository-controlled execution', () => {
  for (const prefix of [
    'STANDARDS_SKIP_GITHUB_CHECK=true ',
    'eval "$(cat .github/settings.local.json)"; ',
  ]) {
    const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
    const steps = workflowSteps(workflow.jobs['required-check'], 'check');
    workflow.jobs['required-check'].steps = steps.map((step) =>
      step.name === 'Check GitHub settings'
        ? { ...step, run: prefix + step.run }
        : step,
    );
    expect(() => assertSettingsTrustBoundary(workflow)).toThrow(
      'complete reviewed bodies',
    );
  }
});

it('rejects removal or weakening of non-exact main cache cleanup', () => {
  for (const store of ['Bun', 'Playwright']) {
    const workflow = structuredClone(parseWorkflow(STANDARDS_WORKFLOW));
    qualityStep(workflow, `Discard non-exact main ${store} restore`).run =
      'echo keep old cache';
    expect(() => assertQualityCacheContract(workflow)).toThrow(
      'discard non-exact',
    );
  }
});
