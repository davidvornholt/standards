import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENTS_PARTS,
  cleanupTmpDirs,
  mkTmp,
  write,
  writeSyncManifest,
} from './cli-test-support';
import { splitAgents } from './own-part';
import { ACTUAL_UPSTREAM } from './repository-test-support';
import { composeAgents, loadManifest, parseManifest } from './sync-payload';

afterEach(cleanupTmpDirs);

const payload = (
  paths: ReadonlyArray<string>,
  seeds: ReadonlyArray<string>,
) => ({
  agents: 'agents-md/part.md',
  seeds,
  paths,
});
const manifestWith = (
  payloads: Record<string, unknown>,
  addons?: unknown,
): unknown => ({
  upstream: 'github:davidvornholt/standards',
  seedDir: 'template',
  payloads,
  ...(addons === undefined ? {} : { addons }),
});
const bothPayloads = { core: payload([], []), bun: payload([], []) };

describe('sync manifest', () => {
  it('accepts the whole seed directory as a seed', () => {
    const manifest = parseManifest(
      manifestWith({ core: payload([], []), bun: payload([], ['.']) }),
    );
    expect(manifest.payloads.bun.seeds).toEqual(['.']);
  });

  it('reads add-ons and treats a missing addons key as none', () => {
    expect(parseManifest(manifestWith(bothPayloads)).addons.size).toBe(0);
    const manifest = parseManifest(
      manifestWith(bothPayloads, {
        'pr-preview': { paths: ['.github/workflows/pr-preview-build.yml'] },
      }),
    );
    expect(manifest.addons.get('pr-preview')?.paths).toEqual([
      '.github/workflows/pr-preview-build.yml',
    ]);
  });

  it('reads the add-ons that offer paths of the Bun payload to core', () => {
    const manifest = parseManifest(
      manifestWith(
        {
          core: payload([], []),
          bun: {
            ...payload(['justfile', 'bunfig.toml'], []),
            addons: { lint: { paths: ['bunfig.toml'] } },
          },
        },
        { extra: { paths: ['a'] } },
      ),
    );
    expect([...manifest.addons]).toEqual([
      ['extra', { paths: ['a'] }],
      ['lint', { paths: ['bunfig.toml'] }],
    ]);
  });

  it.each([
    [
      'a Bun payload add-on with a path the payload lacks',
      manifestWith({
        core: payload(['a'], []),
        bun: { ...payload([], []), addons: { extra: { paths: ['a'] } } },
      }),
      'add-on "extra" of the Bun payload must list only paths of that payload: a',
    ],
    [
      'two Bun payload add-ons with the same path',
      manifestWith({
        core: payload([], []),
        bun: {
          ...payload(['a'], []),
          addons: { one: { paths: ['a'] }, two: { paths: ['a'] } },
        },
      }),
      'paths of Bun payload add-ons must be unique',
    ],
    [
      'an add-on name used twice',
      manifestWith(
        {
          core: payload([], []),
          bun: { ...payload(['a'], []), addons: { extra: { paths: ['a'] } } },
        },
        { extra: { paths: ['b'] } },
      ),
      'add-on names must be unique',
    ],
    [
      'a missing payload',
      manifestWith({ core: payload([], []) }),
      'requires "payloads" with exactly the keys core and bun',
    ],
    [
      'an unknown payload',
      manifestWith({
        core: payload([], []),
        bun: payload([], []),
        rust: payload([], []),
      }),
      'requires "payloads" with exactly the keys core and bun',
    ],
    [
      'a managed AGENTS.md',
      manifestWith({ core: payload(['AGENTS.md'], []), bun: payload([], []) }),
      'must not manage AGENTS.md',
    ],
    [
      'a path in both payloads',
      manifestWith({
        core: payload(['justfile'], []),
        bun: payload(['justfile'], []),
      }),
      'managed paths must be unique across payloads',
    ],
    [
      'a path in a payload and an add-on',
      manifestWith(
        { core: payload(['justfile'], []), bun: payload([], []) },
        { extra: { paths: ['justfile'] } },
      ),
      'managed paths must be unique across payloads and add-ons',
    ],
    [
      'an add-on path inside a payload path',
      manifestWith(
        { core: payload(['.github/actions'], []), bun: payload([], []) },
        { extra: { paths: ['.github/actions/extra'] } },
      ),
      'managed path ".github/actions/extra" is inside managed path ".github/actions"',
    ],
    [
      'an add-on with an invalid name',
      manifestWith(bothPayloads, { 'PR preview': { paths: ['a'] } }),
      'must have a lowercase hyphenated name',
    ],
    [
      'an add-on with an unknown field',
      manifestWith(bothPayloads, { extra: { paths: ['a'], seeds: [] } }),
      'has unsupported field(s): seeds',
    ],
    [
      'an add-on without paths',
      manifestWith(bothPayloads, { extra: { paths: [] } }),
      'must manage at least one path',
    ],
    [
      'an add-on that manages AGENTS.md',
      manifestWith(bothPayloads, { extra: { paths: ['AGENTS.md'] } }),
      'must manage at least one path and not AGENTS.md',
    ],
    [
      'the repository root as a managed path',
      manifestWith({ core: payload(['.'], []), bun: payload([], []) }),
      'must be a normalized repository-relative path: .',
    ],
    [
      'a top-level paths list',
      {
        upstream: 'github:davidvornholt/standards',
        seedDir: 'template',
        paths: [],
      },
      'requires "payloads"',
    ],
  ])('rejects %s', (_label, raw, message) => {
    expect(() => parseManifest(raw)).toThrow(message);
  });
});

describe('AGENTS.md composition', () => {
  it('gives core consumers the core part and Bun consumers both', async () => {
    const up = mkTmp('agents-up-');
    writeSyncManifest(up, up, []);
    const manifest = await loadManifest(join(up, 'sync-standards.json'));

    const core = await composeAgents(up, manifest, 'core');
    const bun = await composeAgents(up, manifest, 'bun');

    expect(core.startsWith(`# AGENTS.md\n\n${AGENTS_PARTS.core}\n`)).toBe(true);
    expect(core).not.toContain(AGENTS_PARTS.bun);
    expect(bun).toContain(`${AGENTS_PARTS.core}\n${AGENTS_PARTS.bun}`);
    for (const composed of [core, bun]) {
      expect(composed.endsWith('\n\n## Project-specific rules\n')).toBe(true);
    }
  });

  it("keeps this repository's AGENTS.md generated from its parts", async () => {
    const manifest = await loadManifest(
      join(ACTUAL_UPSTREAM, 'sync-standards.json'),
    );
    const actual = readFileSync(join(ACTUAL_UPSTREAM, 'AGENTS.md'), 'utf8');
    expect(splitAgents(actual)?.head).toBe(
      await composeAgents(ACTUAL_UPSTREAM, manifest, 'bun'),
    );
  });

  it('refuses a part that contains the local heading', async () => {
    const up = mkTmp('agents-up-');
    writeSyncManifest(up, up, []);
    write(up, 'agents-md/core.md', '## Project-specific rules\n');
    const manifest = await loadManifest(join(up, 'sync-standards.json'));

    await expect(composeAgents(up, manifest, 'core')).rejects.toThrow(
      'must not contain the line "## Project-specific rules"',
    );
  });

  it('splits after the first local heading and puts the halves back together', () => {
    const text = '# AGENTS.md\n\n## Project-specific rules\n\n### Own\n';
    expect(splitAgents(text)).toEqual({
      head: '# AGENTS.md\n\n## Project-specific rules\n',
      tail: '\n### Own\n',
    });
    expect(splitAgents('# AGENTS.md\n')).toBeNull();
  });

  it('keeps the exact line endings and recognizes only the whole heading line', () => {
    expect(splitAgents('# A\r\n## Project-specific rules\r\nown\r\n')).toEqual({
      head: '# A\r\n## Project-specific rules\r\n',
      tail: 'own\r\n',
    });
    expect(splitAgents('# A\n## Project-specific rules')).toEqual({
      head: '# A\n## Project-specific rules',
      tail: '',
    });
    expect(splitAgents('# A\n## Project-specific rules too\n')).toBeNull();
    expect(splitAgents('# A\nSee ## Project-specific rules\n')).toBeNull();
  });
});

describe('canonical core payload', () => {
  // A repository on the core payload has no Bun workspace, so everything the
  // weekly sync and the standards gate run must arrive with core.
  it('carries what the weekly sync and the standards gate need', async () => {
    const { payloads } = await loadManifest(
      join(ACTUAL_UPSTREAM, 'sync-standards.json'),
    );
    expect(payloads.core.paths).toEqual(
      expect.arrayContaining([
        'sync-standards.json',
        '.github/workflows/standards-sync.yml',
        '.github/workflows/standards.yml',
        '.github/workflows/standards-auto-merge.yml',
        '.github/settings.json',
        '.github/actions/sops-secret',
        '.agents/skills/standards-sync',
      ]),
    );
    expect(payloads.core.seeds).toEqual([
      '.github/settings.local.json',
      'secrets/ci.example.yaml',
    ]);
  });
});
