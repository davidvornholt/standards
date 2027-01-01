import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { isRecord } from './github-settings-parse';
import { listManagedFiles, type ManagedEntry } from './managed-files';
import {
  AGENTS_FILE,
  AGENTS_LOCAL_HEADING,
  isSplitFile,
  sourceHead,
  splitAgents,
  withOwnPart,
} from './own-part';
import { ADDON_NAME, type SyncPayload } from './sync-policy';

const MANIFEST = 'sync-standards.json';
const PAYLOADS: ReadonlyArray<SyncPayload> = ['core', 'bun'];

// What one payload adds: the AGENTS.md part, the seeds below `seedDir`, and the
// managed paths. The Bun payload builds on core, so a Bun consumer gets both.
type PayloadManifest = {
  readonly agents: string;
  readonly seeds: ReadonlyArray<string>;
  readonly paths: ReadonlyArray<string>;
};

// An add-on is a set of managed paths that a consumer opts into by name in
// sync-standards.local.json, on top of its payload. It has no AGENTS.md part
// and no seeds: its files are the same in every repository, and the reference
// that documents it lives in a skill every consumer has. The Bun payload can
// also offer some of its own paths as an add-on, for repositories on core.
type AddonManifest = {
  readonly paths: ReadonlyArray<string>;
};

export type Manifest = {
  readonly upstream: string;
  readonly seedDir: string;
  readonly payloads: Readonly<Record<SyncPayload, PayloadManifest>>;
  readonly addons: ReadonlyMap<string, AddonManifest>;
};

export const assertSafeRelativePath = (path: string, label: string): void => {
  // POSIX semantics on every platform: managed paths are repository-relative
  // POSIX paths, and win32 normalize would rewrite `/` to `\` and reject them.
  const normalized = posix.normalize(path);
  if (
    path.length === 0 ||
    path === '.' ||
    isAbsolute(path) ||
    path.includes('\\') ||
    normalized !== path ||
    path.split('/').includes('..')
  ) {
    throw new Error(
      `${label} must be a normalized repository-relative path: ${path}`,
    );
  }
};

const isUnder = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}/`);

// Managed (bucket 1) paths and seed (bucket 2) targets must never overlap, or a
// file would have two owners and `sync` could clobber a repo-owned seed.
const assertDisjoint = (
  managed: ReadonlyArray<string>,
  seeds: ReadonlyArray<string>,
): void => {
  for (const m of managed) {
    for (const s of seeds) {
      if (isUnder(m, s) || isUnder(s, m)) {
        throw new Error(
          `Managed path "${m}" overlaps seed path "${s}"; ownership is ambiguous`,
        );
      }
    }
  }
};

// `.` is allowed only as a seed, where it seeds the whole seed directory.
const pathList = (
  value: unknown,
  label: string,
  allowRoot = false,
): ReadonlyArray<string> => {
  if (!(Array.isArray(value) && value.every((p) => typeof p === 'string'))) {
    throw new Error(`${MANIFEST} requires a string array ${label}`);
  }
  for (const path of value) {
    if (!(allowRoot && path === '.')) {
      assertSafeRelativePath(path, `${MANIFEST} ${label} entry`);
    }
  }
  return value;
};

const parsePayload = (raw: unknown, name: SyncPayload): PayloadManifest => {
  if (!isRecord(raw) || typeof raw.agents !== 'string') {
    throw new Error(
      `${MANIFEST} payload "${name}" must be an object with a string "agents"`,
    );
  }
  assertSafeRelativePath(raw.agents, `${MANIFEST} payload "${name}" agents`);
  const paths = pathList(raw.paths, `"payloads.${name}.paths"`);
  if (paths.includes(AGENTS_FILE)) {
    throw new Error(
      `${MANIFEST} payload "${name}" must not manage ${AGENTS_FILE}; sync generates it from the payload's "agents" parts`,
    );
  }
  return {
    agents: raw.agents,
    seeds: pathList(raw.seeds, `"payloads.${name}.seeds"`, true),
    paths,
  };
};

const assertUnique = (values: ReadonlyArray<string>, label: string): void => {
  if (new Set(values).size !== values.length) {
    throw new Error(
      `${MANIFEST} ${label} must be unique across payloads and add-ons`,
    );
  }
};

const parseAddons = (
  raw: unknown,
  label: string,
): ReadonlyMap<string, AddonManifest> => {
  if (raw === undefined) {
    return new Map();
  }
  if (!isRecord(raw)) {
    throw new Error(`${MANIFEST} "${label}" must be an object`);
  }
  return new Map(
    Object.entries(raw).map(([name, addon]) => {
      if (!(ADDON_NAME.test(name) && isRecord(addon))) {
        throw new Error(
          `${MANIFEST} add-on "${name}" must have a lowercase hyphenated name and an object value`,
        );
      }
      const unknown = Object.keys(addon).filter((key) => key !== 'paths');
      if (unknown.length > 0) {
        throw new Error(
          `${MANIFEST} add-on "${name}" has unsupported field(s): ${unknown.join(', ')}`,
        );
      }
      const paths = pathList(addon.paths, `"${label}.${name}.paths"`);
      if (paths.length === 0 || paths.includes(AGENTS_FILE)) {
        throw new Error(
          `${MANIFEST} add-on "${name}" must manage at least one path and not ${AGENTS_FILE}`,
        );
      }
      return [name, { paths }] as const;
    }),
  );
};

// The add-ons that `payloads.bun.addons` declares. They are kept apart from
// `addons` because their paths already have an owner.
const parseBunAddons = (
  raw: unknown,
  bun: PayloadManifest,
): ReadonlyMap<string, AddonManifest> => {
  const addons = parseAddons(
    isRecord(raw) ? raw.addons : undefined,
    'payloads.bun.addons',
  );
  for (const [name, addon] of addons) {
    const foreign = addon.paths.filter((path) => !bun.paths.includes(path));
    if (foreign.length > 0) {
      throw new Error(
        `${MANIFEST} add-on "${name}" of the Bun payload must list only paths of that payload: ${foreign.join(', ')}`,
      );
    }
  }
  return addons;
};

export const parseManifest = (raw: unknown): Manifest => {
  if (!isRecord(raw)) {
    throw new Error(`${MANIFEST} must be a JSON object`);
  }
  if (typeof raw.upstream !== 'string' || typeof raw.seedDir !== 'string') {
    throw new Error(`${MANIFEST} requires string "upstream" and "seedDir"`);
  }
  assertSafeRelativePath(raw.seedDir, `${MANIFEST} "seedDir"`);
  const { payloads } = raw;
  if (
    !isRecord(payloads) ||
    Object.keys(payloads).length !== PAYLOADS.length ||
    !PAYLOADS.every((name) => Object.hasOwn(payloads, name))
  ) {
    throw new Error(
      `${MANIFEST} requires "payloads" with exactly the keys ${PAYLOADS.join(' and ')}`,
    );
  }
  const core = parsePayload(payloads.core, 'core');
  const bun = parsePayload(payloads.bun, 'bun');
  const ownAddons = parseAddons(raw.addons, 'addons');
  const bunAddons = parseBunAddons(payloads.bun, bun);
  assertUnique([...ownAddons.keys(), ...bunAddons.keys()], 'add-on names');
  const managed = [
    ...core.paths,
    ...bun.paths,
    ...[...ownAddons.values()].flatMap((addon) => addon.paths),
  ];
  assertUnique(managed, 'managed paths');
  for (const path of managed) {
    const nested = managed.find(
      (other) => other !== path && isUnder(path, other),
    );
    if (nested !== undefined) {
      throw new Error(
        `${MANIFEST} managed path "${path}" is inside managed path "${nested}"`,
      );
    }
  }
  assertUnique([...core.seeds, ...bun.seeds], 'seeds');
  return {
    upstream: raw.upstream,
    seedDir: raw.seedDir,
    payloads: { core, bun },
    addons: new Map([...ownAddons, ...bunAddons]),
  };
};

const readManifestJson = async (path: string): Promise<unknown> => {
  if (!existsSync(path)) {
    throw new Error(`Manifest not found: ${path}`);
  }
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
};

export const loadManifest = async (path: string): Promise<Manifest> =>
  parseManifest(await readManifestJson(path));

// A consumer's own manifest is the one the previous sync mirrored in, possibly
// in an older shape. Only its upstream decides anything before the source's
// manifest is read, so a shape change never locks a consumer out of syncing.
export const readManifestUpstream = async (path: string): Promise<string> => {
  const raw = await readManifestJson(path);
  if (!isRecord(raw) || typeof raw.upstream !== 'string') {
    throw new Error(`${MANIFEST} requires a string "upstream"`);
  }
  return raw.upstream;
};

const selectedParts = (
  manifest: Manifest,
  payload: SyncPayload,
): ReadonlyArray<PayloadManifest> =>
  payload === 'core'
    ? [manifest.payloads.core]
    : [manifest.payloads.core, manifest.payloads.bun];

// The given files at or under one of the managed paths.
const ownedBy = (
  paths: ReadonlyArray<string>,
  files: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  files.filter((file) => paths.some((path) => isUnder(file, path)));

const addonPaths = (
  manifest: Manifest,
  addons: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  addons.flatMap((name) => {
    const addon = manifest.addons.get(name);
    if (addon === undefined) {
      const known = [...manifest.addons.keys()];
      throw new Error(
        `sync-standards.local.json selects the add-on "${name}", which the standards source doesn't offer; it offers: ${known.length > 0 ? known.join(', ') : 'none'}`,
      );
    }
    return addon.paths;
  });

// The locked files of the Bun payload that a repository on core didn't select
// through an add-on.
export const unselectedBunFiles = (
  manifest: Manifest,
  addons: ReadonlyArray<string>,
  files: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const selected = new Set(
    ownedBy(
      addons.flatMap((name) => manifest.addons.get(name)?.paths ?? []),
      files,
    ),
  );
  return ownedBy(manifest.payloads.bun.paths, files).filter(
    (file) => !selected.has(file),
  );
};

// Each selected add-on whose files the lock lacks and each other add-on whose
// files it holds, so `check` can ask for the sync that adds or removes them.
// Files that the payload brings anyway don't make an add-on an extra.
export const unsyncedAddons = (
  manifest: Manifest,
  {
    payload,
    addons,
    files,
  }: {
    readonly payload: SyncPayload;
    readonly addons: ReadonlyArray<string>;
    readonly files: ReadonlyArray<string>;
  },
): {
  readonly missing: ReadonlyArray<string>;
  readonly extra: ReadonlyArray<string>;
} => ({
  // Every declared path needs a locked file, so a lock that lost one of an
  // add-on's paths, such as after the add-on gained a path, counts as missing.
  missing: addons.filter((name) =>
    addonPaths(manifest, [name]).some(
      (path) => ownedBy([path], files).length === 0,
    ),
  ),
  extra: [...manifest.addons]
    .filter(
      ([name, addon]) =>
        !addons.includes(name) &&
        !selectedParts(manifest, payload).some((part) =>
          addon.paths.every((path) => part.paths.includes(path)),
        ) &&
        ownedBy(addon.paths, files).length > 0,
    )
    .map(([name]) => name),
});

// One self-contained file rather than `@` imports: Codex doesn't expand them,
// and an import of a part that doesn't apply would dangle.
export const composeAgents = async (
  srcDir: string,
  manifest: Manifest,
  payload: SyncPayload,
): Promise<string> => {
  const parts = await Promise.all(
    selectedParts(manifest, payload).map(async (part) =>
      (await readFile(join(srcDir, part.agents), 'utf8')).trim(),
    ),
  );
  if (parts.some((part) => splitAgents(part) !== null)) {
    throw new Error(
      `An AGENTS.md part must not contain the line "${AGENTS_LOCAL_HEADING}"`,
    );
  }
  return `${['# AGENTS.md', ...parts, AGENTS_LOCAL_HEADING].join('\n\n')}\n`;
};

export type PayloadPlan = {
  readonly seeds: ReadonlyMap<string, ManagedEntry>;
  readonly upstream: ReadonlyMap<string, ManagedEntry>;
};

// Lists what init and sync mirror for one payload and its add-ons. Each split file keeps the
// consumer's own part and is staged in a temporary directory that lives only as
// long as `use`.
export const withPayloadPlan = async <T>(
  {
    manifest,
    srcDir,
    payload,
    addons,
    consumer,
  }: {
    readonly manifest: Manifest;
    readonly srcDir: string;
    readonly payload: SyncPayload;
    readonly addons: ReadonlyArray<string>;
    readonly consumer: string;
  },
  use: (plan: PayloadPlan) => Promise<T>,
): Promise<T> => {
  const parts = selectedParts(manifest, payload);
  const paths = [
    ...new Set([
      ...parts.flatMap((part) => part.paths),
      ...addonPaths(manifest, addons),
    ]),
  ];
  const seeds = await listManagedFiles(
    join(srcDir, manifest.seedDir),
    parts.flatMap((part) => part.seeds),
  );
  assertDisjoint([...paths, AGENTS_FILE], [...seeds.keys()]);
  const listed = await listManagedFiles(srcDir, paths);
  const heads: ReadonlyArray<readonly [string, string]> = [
    [AGENTS_FILE, await composeAgents(srcDir, manifest, payload)],
    ...(await Promise.all(
      paths
        .filter(isSplitFile)
        .map(
          async (rel) => [rel, await sourceHead(rel, listed.get(rel))] as const,
        ),
    )),
  ];
  const staging = await mkdtemp(join(tmpdir(), 'standards-split-'));
  try {
    const upstream = new Map(listed);
    await Promise.all(
      heads.map(async ([rel, head]) => {
        const staged = join(staging, rel);
        await mkdir(dirname(staged), { recursive: true });
        await writeFile(staged, await withOwnPart(rel, head, consumer));
        upstream.set(rel, { kind: 'file', absolutePath: staged });
      }),
    );
    return await use({ seeds, upstream });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

// The standards source repository's own AGENTS.md is the Bun composition of its
// parts, kept in step by its root gate.
export const readSourceAgents = async (
  dir: string,
): Promise<{ readonly composed: string; readonly current: string | null }> => {
  const manifest = await loadManifest(join(dir, MANIFEST));
  const path = join(dir, AGENTS_FILE);
  return {
    composed: await composeAgents(dir, manifest, 'bun'),
    current: existsSync(path) ? await readFile(path, 'utf8') : null,
  };
};
