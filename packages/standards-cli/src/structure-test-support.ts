import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const tmps: Array<string> = [];
export const cleanupStructureTmps = (): void => {
  for (const dir of tmps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
};
export const newStructureTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmps.push(dir);
  return dir;
};
export const writeInto = (root: string, rel: string, content: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
};

export const CANONICAL_SCRIPTS = {
  'check-types': 'tsc --noEmit',
  test: 'bun test',
};
// Linting and formatting run once from the repository root, so these live only in the root
// manifest and never in a workspace.
export const ROOT_LINT_SCRIPTS = {
  lint: 'bun lint',
  'lint:fix': 'bun lint --fix && bun fmt',
  fmt: 'bun fmt',
  'fmt:check': 'bun fmt --check',
};
// Turbo runs the root lint scripts only through these root tasks.
export const ROOT_LINT_TASKS = {
  '//#lint': { outputs: [] },
  '//#fmt:check': { outputs: [] },
  '//#lint:fix': { cache: false, outputs: [] },
};
export const CANONICAL_TURBO_TASKS = {
  ...ROOT_LINT_TASKS,
  'check-types': { dependsOn: ['transit'], outputs: [] },
  test: { dependsOn: ['transit'], outputs: [] },
  transit: { dependsOn: ['^transit'] },
};
export const turboJson = (
  tasks: Record<string, unknown> = CANONICAL_TURBO_TASKS,
): string =>
  `${JSON.stringify({ $schema: 'https://turbo.build/schema.json', tasks })}\n`;
export const TSCONFIG =
  '{ "extends": "@davidvornholt/typescript-config/base" }\n';

const fakeEnc = (data: string): string =>
  `ENC[AES256_GCM,data:${data},iv:aWl2,tag:dGFn,type:str]`;
export const FAKE_ENC = fakeEnc('eA==');
export const CI_SOPS_METADATA_YAML = [
  'sops:',
  '    age:',
  '        - recipient: age1test',
  '          enc: test-recipient-envelope',
  '    version: 3.9.0',
  `    mac: ${fakeEnc('bWFj')}`,
  '',
].join('\n');
// The shape every consumer's encrypted CI secrets file must carry: the leaf
// keys stay plaintext under SOPS, values are opaque ciphertext.
export const CI_SECRETS_YAML = [
  'ci:',
  '    broker_app:',
  `        app_id: ${fakeEnc('YXBw')}`,
  `        client_id: ${fakeEnc('Y2xp')}`,
  `        private_key: ${fakeEnc('a2V5')}`,
  CI_SOPS_METADATA_YAML,
].join('\n');
export const CI_EXAMPLE_YAML = [
  'ci:',
  '  broker_app:',
  '    app_id: replace-with-the-broker-github-app-id',
  '    client_id: replace-with-the-broker-github-app-client-id',
  '    private_key: replace-with-the-broker-github-app-private-key',
  '',
].join('\n');
export const writeCiSecretsPair = (root: string): void => {
  writeInto(root, 'secrets/ci.yaml', CI_SECRETS_YAML);
  writeInto(root, 'secrets/ci.example.yaml', CI_EXAMPLE_YAML);
};

export const consumerRootManifest = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: 'app',
  version: '0.0.0',
  packageManager: 'bun@1.4.0',
  workspaces: ['apps/*', 'packages/*'],
  scripts: {
    standards: 'bash .agents/skills/standards-sync/scripts/standards.sh',
    check:
      'bun run standards check && turbo run lint fmt:check check-types test build test:browser --output-logs=errors-only',
    'check:fix':
      'bun run standards check && turbo run lint:fix check-types test build test:browser --output-logs=errors-only',
    ...ROOT_LINT_SCRIPTS,
  },
  ...overrides,
});

// A consumer with one app and one package, both canonical, no browser suite.
export const buildConsumer = (
  root: Record<string, unknown> = consumerRootManifest(),
): string => {
  const consumer = newStructureTmp('structure-');
  writeInto(consumer, 'package.json', JSON.stringify(root));
  writeInto(consumer, 'turbo.json', turboJson());
  writeInto(
    consumer,
    'sync-standards.json',
    JSON.stringify({
      upstream: 'github:davidvornholt/standards',
      seedDir: 'template',
      payloads: {
        core: { agents: 'agents-md/core.md', seeds: [], paths: [] },
        bun: { agents: 'agents-md/bun.md', seeds: [], paths: [] },
      },
    }),
  );
  writeInto(
    consumer,
    'apps/web/package.json',
    JSON.stringify({
      name: '@repo/web',
      version: '0.0.0',
      scripts: CANONICAL_SCRIPTS,
      dependencies: { '@repo/ui': 'workspace:*' },
    }),
  );
  writeInto(consumer, 'apps/web/tsconfig.json', TSCONFIG);
  writeInto(
    consumer,
    'packages/ui/package.json',
    JSON.stringify({
      name: '@repo/ui',
      version: '0.0.0',
      exports: { './button': './src/button.tsx' },
      scripts: CANONICAL_SCRIPTS,
    }),
  );
  writeInto(consumer, 'packages/ui/tsconfig.json', TSCONFIG);
  writeCiSecretsPair(consumer);
  return consumer;
};
