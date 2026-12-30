// PATH-shim harness for the canonical app-release action's release.sh. Stubs
// stand in for the tools it calls and record every call, so suites can drive
// each host outcome and assert what reached which process without network
// access or a real runner.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REGISTRY_BEARER,
  statusOutput,
  writeRegistry,
} from './app-release-action-registry-support';
import {
  installStubs,
  readCalls,
  type StubCall,
} from './app-release-action-stubs';
import { type RunResult, write } from './cli-test-support';
import { ACTUAL_UPSTREAM } from './repository-test-support';

export const APP_RELEASE_ACTION_DIR = join(
  ACTUAL_UPSTREAM,
  '.github/actions/app-release',
);
export const APP_RELEASE_ACTION = join(APP_RELEASE_ACTION_DIR, 'action.yml');
export const APP_RELEASE_SCRIPT = join(APP_RELEASE_ACTION_DIR, 'release.sh');

const DIGEST_HEX_LENGTH = 64;

export const OIDC_TOKEN =
  'eyJhbGciOiJSUzI1NiIsImtpZCI6InRlc3QifQ.eyJzdWIiOiJyZXBvOmV4YW1wbGUvYXBwIn0.c2lnbmF0dXJlLWJ5dGVz';
export const AGE_KEY = 'AGE-SECRET-KEY-1TESTAGEKEYVALUE';
export const REGISTRY_TOKEN = 'ghs_registryTokenValue';
export const REQUEST_TOKEN = 'request-token-value';
export const SSH_PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'QyNTUxOQAAACBzZWNyZXQta2V5LW1hdGVyaWFsLWZvci10ZXN0cw==',
  '-----END OPENSSH PRIVATE KEY-----',
  '',
].join('\n');
export const HOST = 'prod-1.example.com';
export const KNOWN_HOST = `${HOST} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFkom7Y24gnBa9X+gUDBZvlCnXiuKTo87ROOtlMpgNH5`;
export const DIGEST_A = `sha256:${'a'.repeat(DIGEST_HEX_LENGTH)}`;
export const DIGEST_B = `sha256:${'b'.repeat(DIGEST_HEX_LENGTH)}`;
export const DIGEST_C = `sha256:${'c'.repeat(DIGEST_HEX_LENGTH)}`;

export type AppReleaseInputs = {
  readonly command: string;
  readonly images: string;
  readonly unit: string;
  readonly host: string;
  readonly knownHost: string;
  readonly ageKey: string;
  readonly sshKeyPath: string;
  readonly audience: string;
  readonly tagProduction: string;
  readonly registryToken: string;
};

export type HostCall = {
  readonly output: string;
  readonly status?: number;
};

export type AppReleaseOptions = {
  readonly inputs?: Partial<AppReleaseInputs>;
  // What the status call before a release returns; by default a unit that
  // pulls its images.
  readonly statusCall?: HostCall;
  // The host calls after the status call of a release, in order; by default
  // one call answered by sshOutput and sshStatus.
  readonly hostCalls?: ReadonlyArray<HostCall>;
  // Blobs of the fake registries, by repository path such as example/web,
  // each a manifest or blob keyed by its digest.
  readonly registry?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  // The token realm every fake registry's challenge names instead of its own.
  readonly registryRealm?: string;
  readonly withoutOidc?: boolean;
  readonly createSecretFile?: boolean;
  readonly oidcResponse?: string;
  readonly oidcStatus?: number;
  readonly sopsOutput?: string;
  readonly sopsStatus?: number;
  readonly sshOutput?: string;
  readonly sshStatus?: number;
  readonly dockerFailOn?: 'login' | 'imagetools' | '';
};

export type AppReleaseRun = {
  readonly result: RunResult;
  readonly log: string;
  readonly output: string;
  readonly summary: string;
  readonly workDir: string;
  readonly workDirRemains: boolean;
  readonly calls: (tool: string) => ReadonlyArray<StubCall>;
};

const DEFAULT_INPUTS: AppReleaseInputs = {
  command: 'release',
  images: `web@${DIGEST_A}\n`,
  unit: 'shop',
  host: HOST,
  knownHost: KNOWN_HOST,
  ageKey: AGE_KEY,
  sshKeyPath: 'ci.app_release.ssh_private_key',
  audience: 'app-release',
  tagProduction: 'true',
  registryToken: REGISTRY_TOKEN,
};

export const liveApp = (
  digest: string,
  previousDigest: string | null,
  slot: string | null = 'green',
  repository = 'ghcr.io/example/web',
) => ({ repository, digest, previousDigest, slot });

type Fixture = {
  readonly callsDir: string;
  readonly outputPath: string;
  readonly root: string;
  readonly runnerTemp: string;
  readonly summaryPath: string;
  readonly workDir: string;
  readonly workspace: string;
};

// A release starts with a status call; each call reads its output and exit
// status from fake-data/ssh-{output,status}.<call number>.
const writeHostCalls = (root: string, options: AppReleaseOptions) => {
  const command = options.inputs?.command ?? DEFAULT_INPUTS.command;
  const hostCalls = [
    ...(command === 'release'
      ? [options.statusCall ?? { output: statusOutput() }]
      : []),
    ...(options.hostCalls ?? [
      { output: options.sshOutput ?? '', status: options.sshStatus ?? 0 },
    ]),
  ];
  for (const [index, call] of hostCalls.entries()) {
    write(root, `fake-data/ssh-output.${index}`, call.output);
    write(root, `fake-data/ssh-status.${index}`, `${call.status ?? 0}\n`);
  }
};

// Fake host, OIDC, and SOPS responses live in files rather than variables, so
// the environment each stub records holds only what release.sh passed on.
const createFixture = (options: AppReleaseOptions): Fixture => {
  const root = mkdtempSync(join(tmpdir(), 'app-release-action-'));
  const runnerTemp = join(root, 'runner');
  const fixture = {
    callsDir: join(root, 'calls'),
    outputPath: join(root, 'github-output'),
    root,
    runnerTemp,
    summaryPath: join(root, 'github-step-summary'),
    workDir: join(runnerTemp, 'app-release.test'),
    workspace: join(root, 'workspace'),
  };
  for (const directory of [
    fixture.workspace,
    fixture.workDir,
    fixture.callsDir,
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  installStubs(root);
  if (options.createSecretFile ?? true) {
    write(fixture.workspace, 'secrets/ci.yaml', 'encrypted\n');
  }
  write(
    root,
    'fake-data/oidc-response',
    options.oidcResponse ?? JSON.stringify({ count: 1, value: OIDC_TOKEN }),
  );
  write(root, 'fake-data/sops-output', options.sopsOutput ?? SSH_PRIVATE_KEY);
  writeHostCalls(root, options);
  writeRegistry(root, options.registry ?? {});
  if (options.registryRealm !== undefined) {
    write(root, 'fake-data/registry-realm', options.registryRealm);
  }
  return fixture;
};

const OIDC_REQUEST_VARIABLE = /^ACTIONS_ID_TOKEN_REQUEST_/u;

const childEnvironment = (
  baseEnvironment: Readonly<Record<string, string | undefined>>,
  basePath: string,
  fixture: Fixture,
  options: AppReleaseOptions,
): Record<string, string> => {
  const inputs = { ...DEFAULT_INPUTS, ...options.inputs };
  const environment: Record<string, string | undefined> = {
    ...baseEnvironment,
    PATH: `${join(fixture.root, 'bin')}:${basePath}`,
    CALLS: fixture.callsDir,
    FAKE_DATA: join(fixture.root, 'fake-data'),
    FAKE_SOPS: join(fixture.root, 'fake-sops/sops'),
    FAKE_SOPS_STATUS: String(options.sopsStatus ?? 0),
    FAKE_OIDC_STATUS: String(options.oidcStatus ?? 0),
    FAKE_REGISTRY_BEARER: REGISTRY_BEARER,
    FAKE_DOCKER_FAIL_ON: options.dockerFailOn ?? '',
    ACTIONS_ID_TOKEN_REQUEST_URL:
      'https://oidc.example.test/token?api-version=2.0',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
    APP_RELEASE_GITHUB_TOKEN: 'fixture-api-token',
    APP_RELEASE_COMMAND: inputs.command,
    APP_RELEASE_IMAGES: inputs.images,
    APP_RELEASE_UNIT: inputs.unit,
    APP_RELEASE_HOST: inputs.host,
    APP_RELEASE_KNOWN_HOST: inputs.knownHost,
    APP_RELEASE_AGE_KEY: inputs.ageKey,
    APP_RELEASE_SSH_KEY_PATH: inputs.sshKeyPath,
    APP_RELEASE_AUDIENCE: inputs.audience,
    APP_RELEASE_TAG_PRODUCTION: inputs.tagProduction,
    APP_RELEASE_REGISTRY_TOKEN: inputs.registryToken,
    APP_RELEASE_WORK_DIR: fixture.workDir,
    GITHUB_ACTOR: 'release-bot',
    GITHUB_OUTPUT: fixture.outputPath,
    GITHUB_STEP_SUMMARY: fixture.summaryPath,
    GITHUB_WORKSPACE: fixture.workspace,
    RUNNER_TEMP: fixture.runnerTemp,
  };
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !(options.withoutOidc === true && OIDC_REQUEST_VARIABLE.test(entry[0])),
    ),
  );
};

const readIfPresent = (path: string): string =>
  existsSync(path) ? readFileSync(path, 'utf8') : '';

export const createAppReleaseRunner =
  (baseEnvironment: Readonly<Record<string, string | undefined>>) =>
  (options: AppReleaseOptions = {}): AppReleaseRun => {
    const basePath = baseEnvironment.PATH;
    if (basePath === undefined) {
      throw new Error('base environment must define PATH for the shim prefix');
    }
    const fixture = createFixture(options);
    try {
      const child = spawnSync('bash', [APP_RELEASE_SCRIPT], {
        cwd: fixture.workspace,
        encoding: 'utf8',
        env: childEnvironment(baseEnvironment, basePath, fixture, options),
      });
      const result: RunResult = {
        stdout: child.stdout,
        stderr: child.stderr,
        status: child.status ?? 1,
      };
      const calls = readCalls(fixture.callsDir);
      return {
        result,
        log: `${result.stdout}${result.stderr}`,
        output: readIfPresent(fixture.outputPath),
        summary: readIfPresent(fixture.summaryPath),
        workDir: fixture.workDir,
        workDirRemains: existsSync(fixture.workDir),
        calls: (tool) => calls.get(tool) ?? [],
      };
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  };

// Runs a scenario on first use and shares the result, so several tests can
// assert on one run of the script.
export const sharedRun = (
  scenario: () => AppReleaseRun,
): (() => AppReleaseRun) => {
  let run: AppReleaseRun | undefined;
  return () => {
    run ??= scenario();
    return run;
  };
};
