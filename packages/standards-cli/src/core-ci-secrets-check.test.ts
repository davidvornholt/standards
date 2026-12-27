import { afterEach, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import {
  cleanupTmpDirs,
  mkTmp,
  type RunResult,
  runProcess,
  SOPS_ACTION,
  write,
  writeSyncManifest,
} from './cli-test-support';
import { writeCiSecretsPair } from './structure-test-support';
import { SUBPROCESS_TIMEOUT_MS } from './subprocess-timeout-test-support';

afterEach(cleanupTmpDirs);

const ENGINE = join(import.meta.dir, 'cli.ts');
const ACTION = '.github/actions/sops-secret/action.yml';

const run = (consumer: string, args: ReadonlyArray<string>): RunResult =>
  runProcess('bun', consumer, [ENGINE, ...args], process.env);

const coreConsumer = (): string => {
  const up = mkTmp('core-secrets-up-');
  writeSyncManifest(up, up, [], ['sync-standards.json', ACTION]);
  mkdirSync(dirname(join(up, ACTION)), { recursive: true });
  copyFileSync(SOPS_ACTION, join(up, ACTION));
  const consumer = mkTmp('core-secrets-cons-');
  execFileSync('git', ['init', '--quiet', consumer]);
  write(consumer, 'sync-standards.local.json', '{ "payload": "core" }\n');
  writeCiSecretsPair(consumer);
  const init = run(consumer, ['init', '--from', up, '--dir', consumer]);
  if (init.status !== 0) {
    throw new Error(`init failed: ${init.stderr}`);
  }
  return consumer;
};

it('passes check with a well-formed CI secrets pair', () => {
  const consumer = coreConsumer();
  const result = run(consumer, ['check', '--dir', consumer]);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('standards ci:');
});

it('fails check on an example that no longer mirrors secrets/ci.yaml', () => {
  const consumer = coreConsumer();
  write(consumer, 'secrets/ci.example.yaml', 'ci: {}\n');

  const result = run(consumer, ['check', '--dir', consumer]);

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'secrets/ci.example.yaml: missing key "ci.broker_app.client_id"',
  );
});

it('fails check on a missing secrets/ci.yaml while automatic sync is on', () => {
  const consumer = coreConsumer();
  rmSync(join(consumer, 'secrets/ci.yaml'));

  const result = run(consumer, ['check', '--dir', consumer]);

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('secrets/ci.yaml: must exist');
});

it(
  'refuses to seed through a symlinked secrets directory',
  () => {
    const up = mkTmp('core-secrets-up-');
    writeSyncManifest(up, up, [], ['sync-standards.json']);
    const manifest = JSON.parse(
      readFileSync(join(up, 'sync-standards.json'), 'utf8'),
    ) as { payloads: { core: { seeds: Array<string> } } };
    manifest.payloads.core.seeds = [
      '.github/settings.local.json',
      'secrets/ci.example.yaml',
    ];
    write(up, 'sync-standards.json', JSON.stringify(manifest));
    write(up, 'template/.github/settings.local.json', '{}\n');
    write(up, 'template/secrets/ci.example.yaml', 'ci: {}\n');
    const consumer = mkTmp('core-secrets-cons-');
    execFileSync('git', ['init', '--quiet', consumer]);
    write(consumer, 'sync-standards.local.json', '{ "payload": "core" }\n');
    const shared = mkTmp('core-secrets-shared-');
    symlinkSync(shared, join(consumer, 'secrets'));

    const result = run(consumer, ['init', '--from', up, '--dir', consumer]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'secrets/ci.example.yaml is below the symlink secrets',
    );
    expect(readdirSync(shared)).toEqual([]);
    expect(existsSync(join(consumer, '.github/settings.local.json'))).toBe(
      false,
    );
  },
  SUBPROCESS_TIMEOUT_MS,
);

it.each([
  ['uses: ./../outside', 'references a local action outside the repository'],
  [
    'name: first\nname: duplicate',
    'must contain valid YAML with unique mapping keys',
  ],
])(
  'rejects invalid nested actions during sync and check: %s',
  (body, problem) => {
    const consumer = coreConsumer();
    write(
      consumer,
      '.github/workflows/test.yml',
      'jobs: { test: { steps: [{ uses: ./actions/test }] } }\n',
    );
    write(consumer, 'actions/test/action.yml', body);
    const up = mkTmp('invalid-action-up-');
    writeSyncManifest(up, up, [], ['sync-standards.json', ACTION]);
    write(up, ACTION, 'outputs: { value: { value: result } }\n');
    const previous = readFileSync(join(consumer, ACTION), 'utf8');
    for (const args of [['sync', '--from', up], ['check']]) {
      const result = run(consumer, [...args, '--dir', consumer]);
      expect(result.stderr).toContain(`actions/test/action.yml ${problem}`);
      expect(result.status).toBe(1);
      expect(readFileSync(join(consumer, ACTION), 'utf8')).toBe(previous);
    }
  },
);
