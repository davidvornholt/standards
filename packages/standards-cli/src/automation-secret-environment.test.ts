import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ACTUAL_UPSTREAM } from './repository-test-support';
import { expression } from './standards-sync-broker-workflow-contract';

const readWorkflow = (name: string) =>
  parseYaml(
    readFileSync(join(ACTUAL_UPSTREAM, '.github/workflows', name), 'utf8'),
  ) as {
    readonly on: Readonly<Record<string, unknown>>;
    readonly jobs: Readonly<
      Record<
        string,
        {
          readonly environment?: string;
          readonly steps?: ReadonlyArray<Readonly<Record<string, unknown>>>;
        }
      >
    >;
  };

const sync = readWorkflow('standards-sync.yml');
const autoMerge = readWorkflow('standards-auto-merge.yml');

describe('automation bootstrap secret scope', () => {
  it('binds the secret-consuming job to the repository-selected environment', () => {
    const selectedEnvironment = expression('vars.CI_SECRETS_ENVIRONMENT');
    expect(sync.jobs.sync?.environment).toBe(selectedEnvironment);
    expect(sync.jobs.policy?.environment).toBeUndefined();
    expect(autoMerge.jobs.dependabot?.environment).toBe(selectedEnvironment);
    expect(autoMerge.jobs.sync?.environment).toBe(selectedEnvironment);
    expect(autoMerge.jobs.update?.environment).toBe(selectedEnvironment);
    expect(autoMerge.jobs.pending?.environment).toBeUndefined();
  });
});
