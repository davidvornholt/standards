// PATH-shim harness that extracts the canonical SOPS action's embedded script
// from the YAML and runs it under bash, so suites can drive every setup and
// decrypt outcome deterministically without network access or a real runner.

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mkTmp,
  runProcess,
  type RunResult,
  write,
  yamlRunScript,
} from './cli-test-support';
import { SOPS_ACTION } from './repository-test-support';

const EXECUTABLE_MODE = 0o755;

export type SopsActionOptions = {
  readonly ageKey?: string;
  readonly createSecretFile?: boolean;
  readonly curlStatus?: number;
  readonly script?: string;
  readonly secretKey?: string;
  readonly secretRoot?: string;
  readonly sha256Status?: number;
  readonly sopsOutput?: string;
  readonly sopsStatus?: number;
  readonly unameMachine?: string;
};

export type SopsActionRun = {
  readonly curlCalled: boolean;
  readonly environment: string;
  readonly output: string;
  readonly result: RunResult;
  readonly sopsBinaryPresent: boolean;
  readonly sopsExecuted: boolean;
};

const shim = (fixture: string, rel: string, lines: ReadonlyArray<string>) => {
  write(fixture, rel, [...lines, ''].join('\n'));
  chmodSync(join(fixture, rel), EXECUTABLE_MODE);
};

const DEFAULT_OPTIONS = {
  ageKey: 'age-secret-key',
  createSecretFile: true,
  curlStatus: 0,
  script: yamlRunScript(SOPS_ACTION, 'Resolve and validate secret'),
  secretKey: 'example_token',
  secretRoot: 'ci',
  sha256Status: 0,
  sopsOutput: JSON.stringify({
    ci: { example_token: 'resolved-token' },
  }),
  sopsStatus: 0,
  unameMachine: 'x86_64',
} satisfies Required<SopsActionOptions>;

export const createSopsActionRunner =
  (baseEnvironment: Readonly<Record<string, string | undefined>>) =>
  (options: SopsActionOptions = {}): SopsActionRun => {
    const basePath = baseEnvironment.PATH;
    if (basePath === undefined) {
      throw new Error('base environment must define PATH for the shim prefix');
    }
    const resolved = { ...DEFAULT_OPTIONS, ...options };
    const fixture = mkTmp('sops-action-');
    const bin = join(fixture, 'bin');
    const runnerTemp = join(fixture, 'runner');
    mkdirSync(bin);
    mkdirSync(runnerTemp);
    const fakeSops = join(fixture, 'fake-sops');
    const curlMarker = join(fixture, 'curl-called');
    const sopsMarker = join(fixture, 'sops-executed');
    const environmentPath = join(fixture, 'github-env');
    const outputPath = join(fixture, 'github-output');
    shim(fixture, 'bin/uname', [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `printf '%s\\n' "$FAKE_UNAME_MACHINE"`,
    ]);
    shim(fixture, 'bin/curl', [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'output=""; previous=""',
      'for argument; do if [ "$previous" = -sSfLo ]; then output=$argument; fi; previous=$argument; done',
      'printf called > "$CURL_MARKER"',
      'if [ "$FAKE_CURL_STATUS" -ne 0 ]; then',
      '  printf partial > "$output"',
      '  exit "$FAKE_CURL_STATUS"',
      'fi',
      'cp "$FAKE_SOPS" "$output"',
    ]);
    shim(fixture, 'bin/sha256sum', [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'read -r digest target',
      '[[ "$digest" =~ ^[a-f0-9]{64}$ ]] || exit 1',
      '[ "$target" = "$RUNNER_TEMP/sops" ] || exit 1',
      'cmp -s "$target" "$FAKE_SOPS" || exit 1',
      'exit "$FAKE_SHA256_STATUS"',
    ]);
    shim(fixture, 'fake-sops', [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'printf executed > "$SOPS_MARKER"',
      'if [ "$FAKE_SOPS_STATUS" -ne 0 ]; then',
      '  exit "$FAKE_SOPS_STATUS"',
      'fi',
      `printf '%s' "$FAKE_SOPS_OUTPUT"`,
    ]);
    if (resolved.createSecretFile) {
      write(fixture, 'secrets/ci.yaml', 'encrypted\n');
    }
    const result = runProcess(
      'bash',
      fixture,
      ['-euo', 'pipefail', '-c', resolved.script],
      {
        ...baseEnvironment,
        CURL_MARKER: curlMarker,
        FAKE_CURL_STATUS: String(resolved.curlStatus),
        FAKE_SHA256_STATUS: String(resolved.sha256Status),
        FAKE_SOPS: fakeSops,
        FAKE_SOPS_OUTPUT: resolved.sopsOutput,
        FAKE_SOPS_STATUS: String(resolved.sopsStatus),
        FAKE_UNAME_MACHINE: resolved.unameMachine,
        GITHUB_ENV: environmentPath,
        GITHUB_OUTPUT: outputPath,
        PATH: `${bin}:${basePath}`,
        RUNNER_TEMP: runnerTemp,
        RELEASE_API_TOKEN: 'fixture-api-token',
        SOPS_AGE_KEY: resolved.ageKey,
        SOPS_MARKER: sopsMarker,
        SOPS_SECRET_FILE: 'secrets/ci.yaml',
        SOPS_SECRET_KEY: resolved.secretKey,
        SOPS_SECRET_ROOT: resolved.secretRoot,
      },
    );
    return {
      curlCalled: existsSync(curlMarker),
      environment: existsSync(environmentPath)
        ? readFileSync(environmentPath, 'utf8')
        : '',
      output: existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '',
      result,
      sopsBinaryPresent: existsSync(join(runnerTemp, 'sops')),
      sopsExecuted: existsSync(sopsMarker),
    };
  };
