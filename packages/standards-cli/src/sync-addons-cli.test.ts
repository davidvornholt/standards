// Black-box init, sync, and check for add-ons, the opt-in sets of managed
// paths a consumer selects in sync-standards.local.json.

import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import {
  cleanupTmpDirs,
  mkTmp,
  type RunResult,
  runProcess,
  write,
  writeSyncManifest,
} from './cli-test-support';
import { writeCiSecretsPair } from './structure-test-support';

afterEach(cleanupTmpDirs);

const ENGINE = join(import.meta.dir, 'cli.ts');
const CORE_POLICY = '{ "payload": "core" }\n';

const run = (cwd: string, args: ReadonlyArray<string>): RunResult =>
  runProcess('bun', cwd, [ENGINE, ...args], process.env);
const read = (root: string, rel: string): string =>
  readFileSync(join(root, rel), 'utf8');
const lockedPaths = (consumer: string): ReadonlyArray<string> =>
  Object.keys(
    (
      JSON.parse(read(consumer, 'sync-standards.lock')) as {
        files: Record<string, string>;
      }
    ).files,
  ).sort((left, right) => left.localeCompare(right));

const buildUpstream = (): string => {
  const up = mkTmp('addon-up-');
  writeSyncManifest(up, up, [], ['sync-standards.json', 'core-managed']);
  write(up, 'core-managed/a.txt', 'core\n');
  return up;
};

// Automatic sync is on, so check requires the CI secrets pair.
const newConsumer = (policy: string): string => {
  const consumer = mkTmp('addon-cons-');
  execFileSync('git', ['init', '--quiet', consumer]);
  writeCiSecretsPair(consumer);
  write(consumer, 'sync-standards.local.json', policy);
  return consumer;
};

const init = (up: string, consumer: string): RunResult =>
  run(consumer, ['init', '--from', up, '--dir', consumer]);

describe('add-ons', () => {
  const addonPolicy = '{ "payload": "core", "addons": ["extra"] }\n';
  const coreLock = ['AGENTS.md', 'core-managed/a.txt', 'sync-standards.json'];
  const withAddon = (paths: ReadonlyArray<string> = ['extra']): string => {
    const up = buildUpstream();
    const manifest = JSON.parse(read(up, 'sync-standards.json')) as Record<
      string,
      unknown
    >;
    write(
      up,
      'sync-standards.json',
      JSON.stringify({ ...manifest, addons: { extra: { paths } } }),
    );
    for (const path of paths) {
      write(up, `${path}/c.txt`, 'extra\n');
    }
    return up;
  };

  it('mirrors a selected add-on and leaves out an unselected one', () => {
    const up = withAddon();
    const selected = newConsumer(addonPolicy);
    const unselected = newConsumer(CORE_POLICY);

    expect(init(up, selected).status).toBe(0);
    expect(init(up, unselected).status).toBe(0);

    expect(lockedPaths(selected)).toEqual([...coreLock, 'extra/c.txt'].sort());
    expect(lockedPaths(unselected)).toEqual(coreLock);
    expect(run(selected, ['check', '--dir', selected]).status).toBe(0);
  });

  it('adds and removes an add-on through sync, and check asks for that sync', () => {
    const up = withAddon();
    const consumer = newConsumer(CORE_POLICY);
    expect(init(up, consumer).status).toBe(0);

    write(consumer, 'sync-standards.local.json', addonPolicy);
    const unsyncedAdd = run(consumer, ['check', '--dir', consumer]);
    expect(unsyncedAdd.status).toBe(1);
    expect(unsyncedAdd.stderr).toContain(
      'run `standards sync` to add the selected add-on extra',
    );
    expect(
      run(consumer, ['sync', '--from', up, '--dir', consumer]).status,
    ).toBe(0);
    expect(read(consumer, 'extra/c.txt')).toBe('extra\n');
    expect(run(consumer, ['check', '--dir', consumer]).status).toBe(0);

    write(consumer, 'sync-standards.local.json', CORE_POLICY);
    const unsyncedRemove = run(consumer, ['check', '--dir', consumer]);
    expect(unsyncedRemove.status).toBe(1);
    expect(unsyncedRemove.stderr).toContain(
      'run `standards sync` to remove the unselected add-on extra',
    );
    expect(
      run(consumer, ['sync', '--from', up, '--dir', consumer]).status,
    ).toBe(0);
    expect(existsSync(join(consumer, 'extra/c.txt'))).toBe(false);
    expect(lockedPaths(consumer)).toEqual(coreLock);
  });

  it('asks for a sync when the lock lacks one path of a selected add-on', () => {
    const up = withAddon(['extra', 'more']);
    const consumer = newConsumer(addonPolicy);
    expect(init(up, consumer).status).toBe(0);
    const lock = JSON.parse(read(consumer, 'sync-standards.lock')) as {
      files: Record<string, string>;
    };
    const { 'more/c.txt': _removed, ...files } = lock.files;
    write(consumer, 'sync-standards.lock', JSON.stringify({ ...lock, files }));
    rmSync(join(consumer, 'more'), { recursive: true });

    const result = run(consumer, ['check', '--dir', consumer]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'run `standards sync` to add the selected add-on extra',
    );
  });

  it('refuses an add-on the source does not offer before writing anything', () => {
    const consumer = newConsumer('{ "addons": ["missing"] }\n');

    const result = init(withAddon(), consumer);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'selects the add-on "missing", which the standards source doesn\'t offer; it offers: extra',
    );
    expect(existsSync(join(consumer, 'sync-standards.lock'))).toBe(false);
  });
});
