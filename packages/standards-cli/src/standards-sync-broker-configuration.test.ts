import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ACTUAL_UPSTREAM } from './repository-test-support';

const SOURCE_POLICY_PATH = join(ACTUAL_UPSTREAM, 'sync-standards.local.json');
const SOURCE_EXAMPLE_PATH = join(ACTUAL_UPSTREAM, 'secrets/ci.example.yaml');
const SOURCE_SECRETS_PATH = join(ACTUAL_UPSTREAM, 'secrets/ci.yaml');
const TEMPLATE_EXAMPLE_PATH = join(
  ACTUAL_UPSTREAM,
  'template/secrets/ci.example.yaml',
);
const STRUCTURE_SECRETS_PATH = join(
  ACTUAL_UPSTREAM,
  'packages/standards-cli/src/structure-secrets.ts',
);
const BROKER_DESTINATION = 'ci:ci.broker_app';
const WRITER_PERMISSIONS = 'Contents write and Workflows write';
const PR_PERMISSIONS = 'Contents read and Pull requests write';
const MERGE_PERMISSIONS =
  'Contents write, Pull requests write, and Workflows write';

const brokerAppMapping = (
  document: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const ci = document.ci as Readonly<Record<string, unknown>>;
  const brokerEntry = Object.entries(ci).find(
    ([key]) => key === ['broker', 'app'].join('_'),
  );
  return brokerEntry?.[1] as Readonly<Record<string, unknown>>;
};

describe('Standards sync broker configuration', () => {
  it('keeps the source and template examples identical', () => {
    const source = readFileSync(SOURCE_EXAMPLE_PATH, 'utf8');
    const template = readFileSync(TEMPLATE_EXAMPLE_PATH, 'utf8');
    const parsed = parseYaml(source) as {
      readonly ci: Readonly<Record<string, unknown>>;
    };
    const brokerApp = brokerAppMapping(parsed);

    expect(source).toBe(template);
    expect(
      Object.keys(brokerApp).sort((left, right) => left.localeCompare(right)),
    ).toEqual(['app_id', 'client_id', 'private_key']);
    expect(
      Object.values(brokerApp).every((value) => typeof value === 'string'),
    ).toBe(true);
  });

  it('tracks every broker App leaf as an encrypted source secret', () => {
    const encrypted = parseYaml(
      readFileSync(SOURCE_SECRETS_PATH, 'utf8'),
    ) as Readonly<Record<string, unknown>>;
    const brokerApp = brokerAppMapping(encrypted);

    expect(
      Object.keys(brokerApp).sort((left, right) => left.localeCompare(right)),
    ).toEqual(['app_id', 'client_id', 'private_key']);
    expect(
      Object.values(brokerApp).every(
        (value) =>
          typeof value === 'string' && value.startsWith('ENC[AES256_GCM,'),
      ),
    ).toBe(true);
  });

  it('opts the source repository out of consuming itself', () => {
    expect(JSON.parse(readFileSync(SOURCE_POLICY_PATH, 'utf8'))).toEqual({
      autoSync: false,
    });
  });
});

describe('Standards sync broker permission contract', () => {
  it('names the broker destination and its exact roles in the example and the checker', () => {
    const sourceExample = readFileSync(SOURCE_EXAMPLE_PATH, 'utf8');
    const templateExample = readFileSync(TEMPLATE_EXAMPLE_PATH, 'utf8');
    const structureSecrets = readFileSync(STRUCTURE_SECRETS_PATH, 'utf8');

    for (const document of [sourceExample, templateExample, structureSecrets]) {
      expect(document).toContain(BROKER_DESTINATION);
      expect(document).toContain(WRITER_PERMISSIONS);
      expect(document).toContain(PR_PERMISSIONS);
      expect(document).toContain(MERGE_PERMISSIONS);
    }
  });
});
