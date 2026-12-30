import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSONC } from 'bun';
import { ACTUAL_UPSTREAM } from './repository-test-support';

type PublishedPackageManifest = {
  readonly version: string;
};

type BunLock = {
  readonly workspaces: Readonly<Record<string, { readonly version: string }>>;
};

const readJson = <T>(relativePath: string): T =>
  JSON.parse(readFileSync(join(ACTUAL_UPSTREAM, relativePath), 'utf8')) as T;

describe('standards CLI release version', () => {
  it('keeps the manifest and lock metadata aligned', () => {
    const packageManifest = readJson<PublishedPackageManifest>(
      'packages/standards-cli/package.json',
    );
    const lock = JSONC.parse(
      readFileSync(join(ACTUAL_UPSTREAM, 'bun.lock'), 'utf8'),
    ) as BunLock;

    expect(lock.workspaces['packages/standards-cli'].version).toBe(
      packageManifest.version,
    );
  });
});
