// The pr-preview add-on reads every repository-specific value from
// .github/pr-preview.json through this action, so its validation is the only
// thing between that file and the workflows' shell commands.

import { afterEach, describe, expect, it } from 'bun:test';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp, write } from './cli-test-support';
import {
  ghFixtures,
  PR_PREVIEW_CONFIG_ACTION,
  runStep,
} from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const VALID = {
  domain: 'pr.app.example.com',
  healthPath: '/api/health',
  host: {
    name: 'prod-2.example.com',
    user: 'root',
    publicKey:
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKTsTgQ4bUoDkNTJMlvSxBqSVGt8Ji1hR9a0mBp0wnzQ',
  },
  deployKey: {
    file: 'secrets/pr-preview.yaml',
    path: 'ci.ssh_private_key',
    fingerprint: 'SHA256:VQYjMqaj6Qe2X2v0wYlEwQ8rC9Ws2lG8n1b0hVQbNjY',
  },
  platform: 'linux/amd64',
  label: 'io.example.app-preview',
  cache: 'ghcr.io/owner/app:buildcache',
  image: { dockerfile: 'Dockerfile', context: '.', target: 'runner' },
  smoke: { script: 'scripts/pr-preview-smoke.sh', postgres: true },
};

const readConfig = (config: unknown) => {
  const repository = mkTmp('pr-preview-config-');
  write(
    repository,
    '.github/pr-preview.json',
    typeof config === 'string' ? config : JSON.stringify(config),
  );
  return runStep(
    {
      file: PR_PREVIEW_CONFIG_ACTION,
      step: 'Read and validate the preview configuration',
      cwd: repository,
      gh: ghFixtures(),
      env: [],
    },
    process.env,
  );
};

describe('pr-preview configuration', () => {
  it('outputs every value of a valid configuration', () => {
    const { result, outputs } = readConfig(VALID);

    expect(result.status).toBe(0);
    expect(outputs).toEqual({
      domain: 'pr.app.example.com',
      'health-path': '/api/health',
      host: 'prod-2.example.com',
      'host-user': 'root',
      'host-public-key': VALID.host.publicKey,
      'deploy-key-file': 'secrets/pr-preview.yaml',
      'deploy-key-path': 'ci.ssh_private_key',
      'deploy-key-fingerprint': VALID.deployKey.fingerprint,
      platform: 'linux/amd64',
      label: 'io.example.app-preview',
      cache: 'ghcr.io/owner/app:buildcache',
      'app-dockerfile': 'Dockerfile',
      'app-context': '.',
      'app-target': 'runner',
      migration: 'false',
      'migration-dockerfile': '',
      'migration-context': '',
      'migration-target': '',
      'smoke-script': 'scripts/pr-preview-smoke.sh',
      'smoke-postgres': 'true',
      'smoke-extra-roles': '',
      'prepare-script': '',
    });
  });

  it('outputs the optional migration image and prepare hook', () => {
    const { result, outputs } = readConfig({
      ...VALID,
      migrationImage: { dockerfile: 'apps/db/Dockerfile', context: '.' },
      prepare: 'scripts/pr-preview-prepare.sh',
    });

    expect(result.status).toBe(0);
    expect(outputs.migration).toBe('true');
    expect(outputs['migration-dockerfile']).toBe('apps/db/Dockerfile');
    expect(outputs['migration-target']).toBe('');
    expect(outputs['prepare-script']).toBe('scripts/pr-preview-prepare.sh');
  });

  it('outputs the roles the smoke database creates', () => {
    const { result, outputs } = readConfig({
      ...VALID,
      smoke: { ...VALID.smoke, extraRoles: ['app_agent', 'select'] },
    });

    expect(result.status).toBe(0);
    expect(outputs['smoke-extra-roles']).toBe('app_agent select');
  });
});

describe('pr-preview configuration errors', () => {
  it.each([
    ['invalid JSON', '{', '.github/pr-preview.json is not valid JSON'],
    [
      'an empty file',
      ' \n',
      '.github/pr-preview.json must hold exactly one JSON document',
    ],
    [
      'two documents',
      `${JSON.stringify(VALID)}\n${JSON.stringify(VALID)}`,
      '.github/pr-preview.json must hold exactly one JSON document',
    ],
    ['an array', [], 'the configuration must be a JSON object'],
    [
      'an unknown key',
      { ...VALID, app: 'web' },
      'the configuration has the unknown key "app"',
    ],
    [
      'a missing key',
      { ...VALID, smoke: undefined },
      'the configuration lacks "smoke"',
    ],
    [
      'a domain with a shell metacharacter',
      { ...VALID, domain: 'pr.example.com;id' },
      'domain must be a lowercase DNS name',
    ],
    [
      'a host key with its host name',
      {
        ...VALID,
        host: {
          ...VALID.host,
          publicKey: `prod-2.example.com ${VALID.host.publicKey}`,
        },
      },
      'host.publicKey must be the host key',
    ],
    [
      'a dockerfile outside the repository',
      { ...VALID, image: { dockerfile: '../Dockerfile', context: '.' } },
      'image.dockerfile must be a repository-relative path',
    ],
    [
      'an absolute smoke script',
      { ...VALID, smoke: { script: '/bin/true', postgres: false } },
      'smoke.script must be a repository-relative path',
    ],
    [
      'a string postgres flag',
      { ...VALID, smoke: { script: 'smoke.sh', postgres: 'true' } },
      'smoke.postgres must be true or false',
    ],
    [
      'a cache outside GHCR',
      { ...VALID, cache: 'docker.io/owner/app:buildcache' },
      'cache must be a GHCR :buildcache reference',
    ],
    [
      'an unsupported platform',
      { ...VALID, platform: 'linux/riscv64' },
      'platform must be linux/amd64 or linux/arm64',
    ],
    [
      'a short fingerprint',
      { ...VALID, deployKey: { ...VALID.deployKey, fingerprint: 'SHA256:x' } },
      'deployKey.fingerprint must be an SHA256',
    ],
    [
      'a health path with a query',
      { ...VALID, healthPath: '/health?full=1' },
      'healthPath must be an absolute URL path',
    ],
    [
      'an unknown migration image key',
      {
        ...VALID,
        migrationImage: { dockerfile: 'Dockerfile', context: '.', tag: 'x' },
      },
      'migrationImage has the unknown key "tag"',
    ],
  ])('rejects %s', (_label, config, message) => {
    const { result, outputs } = readConfig(config);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `::error file=.github/pr-preview.json::${message}`,
    );
    expect(outputs).toEqual({});
  });

  it('rejects a symlinked configuration', () => {
    const repository = mkTmp('pr-preview-config-');
    write(repository, 'elsewhere.json', JSON.stringify(VALID));
    write(repository, '.github/.keep', '');
    symlinkSync(
      '../elsewhere.json',
      join(repository, '.github/pr-preview.json'),
    );

    const { result } = runStep(
      {
        file: PR_PREVIEW_CONFIG_ACTION,
        step: 'Read and validate the preview configuration',
        cwd: repository,
        gh: ghFixtures(),
        env: [],
      },
      process.env,
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('must be a regular file');
  });
});

describe('pr-preview smoke role errors', () => {
  it('rejects extra roles without a database', () => {
    const { result, outputs } = readConfig({
      ...VALID,
      smoke: { script: 'smoke.sh', postgres: false, extraRoles: ['agent'] },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      '::error file=.github/pr-preview.json::smoke.extraRoles needs smoke.postgres',
    );
    expect(outputs).toEqual({});
  });

  it.each([
    ['a role name with SQL', ['agent; DROP ROLE x']],
    ['a quoted role name', ['"Agent"']],
    ['a reserved role name', ['pg_monitor']],
    ['the owner role', ['pr_preview_0']],
    ['the superuser', ['postgres']],
    ['the reserved role public', ['public']],
    ['the reserved role none', ['none']],
    ['a role name with a trailing newline', ['agent\n', 'reader']],
    ['a repeated role', ['agent', 'agent']],
    ['no role', []],
    ['a role string', 'agent'],
  ])('rejects %s', (_label, extraRoles) => {
    const { result, outputs } = readConfig({
      ...VALID,
      smoke: { ...VALID.smoke, extraRoles },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      '::error file=.github/pr-preview.json::smoke.extraRoles must be a non-empty list of distinct lowercase role names other than postgres, public, and none that start with neither pg_ nor pr_preview_',
    );
    expect(outputs).toEqual({});
  });
});
