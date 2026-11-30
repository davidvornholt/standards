import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isContainedPath } from './contained-path';
import { isNonEmptyString, isRecord } from './github-settings-parse';

export const SYNC_POLICY_FILE = 'sync-standards.local.json';
const LINE_BREAK = /[\r\n]/u;

// Which standards a consumer receives: `core` for every repository, `bun` for
// Bun workspaces, which also get core. Existing consumers are all Bun. Add-ons
// in sync-standards.json are opt-in extras on top of either payload.
export type SyncPayload = 'core' | 'bun';

export type SyncPolicy = {
  readonly addons?: ReadonlyArray<string>;
  readonly autoSync?: boolean;
  readonly payload?: SyncPayload;
  readonly ref?: string;
};

const SUPPORTED_FIELDS = new Set(['addons', 'autoSync', 'payload', 'ref']);
export const ADDON_NAME = /^[a-z][a-z0-9-]*$/u;

const isAddonList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) &&
  value.every((name) => typeof name === 'string' && ADDON_NAME.test(name)) &&
  new Set(value).size === value.length;

const parseSyncPolicy = (parsed: unknown): SyncPolicy => {
  if (!isRecord(parsed)) {
    throw new Error(`${SYNC_POLICY_FILE} must be a JSON object`);
  }
  const unsupportedFields = Object.keys(parsed).filter(
    (field) => !SUPPORTED_FIELDS.has(field),
  );
  if (unsupportedFields.length > 0) {
    throw new Error(
      `${SYNC_POLICY_FILE} contains unsupported field(s): ${unsupportedFields.join(', ')}`,
    );
  }
  if (parsed.addons !== undefined && !isAddonList(parsed.addons)) {
    throw new Error(
      `${SYNC_POLICY_FILE} "addons" must be an array of unique add-on names, such as ["pr-preview"]`,
    );
  }
  if (parsed.autoSync !== undefined && typeof parsed.autoSync !== 'boolean') {
    throw new Error(`${SYNC_POLICY_FILE} "autoSync" must be a boolean`);
  }
  if (
    parsed.payload !== undefined &&
    parsed.payload !== 'core' &&
    parsed.payload !== 'bun'
  ) {
    throw new Error(`${SYNC_POLICY_FILE} "payload" must be "core" or "bun"`);
  }
  if (
    parsed.ref !== undefined &&
    (!isNonEmptyString(parsed.ref) || LINE_BREAK.test(parsed.ref))
  ) {
    throw new Error(
      `${SYNC_POLICY_FILE} "ref" must be a non-empty single-line string`,
    );
  }
  return {
    addons: parsed.addons,
    autoSync: parsed.autoSync,
    payload: parsed.payload,
    ref: parsed.ref,
  };
};

export const readSyncPolicy = async (consumer: string): Promise<SyncPolicy> => {
  const path = join(consumer, SYNC_POLICY_FILE);
  const info = await lstat(path).catch((error: unknown) => {
    if (isRecord(error) && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (info === null) {
    return {};
  }
  if (!isContainedPath(consumer, SYNC_POLICY_FILE, 'file')) {
    throw new Error(
      `${SYNC_POLICY_FILE} must be a contained regular file; symlinked paths are not allowed`,
    );
  }
  const raw = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${SYNC_POLICY_FILE} must contain valid JSON`, {
      cause: error,
    });
  }
  return parseSyncPolicy(parsed);
};

export const inspectSyncPolicy = async (
  consumer: string,
): Promise<ReadonlyArray<string>> => {
  try {
    await readSyncPolicy(consumer);
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
};

// Policy validation is unconditional once the file exists. Selection happens
// afterward: explicit refs win for remote sources, while local paths are used
// as-is and ignore only the already-validated policy ref.
export const selectedSyncRef = (
  src: string,
  explicitRef: string | undefined,
  policy: SyncPolicy,
): string | undefined =>
  existsSync(src) ? explicitRef : (explicitRef ?? policy.ref);

export const selectedPayload = (policy: SyncPolicy): SyncPayload =>
  policy.payload ?? 'bun';

export const selectedAddons = (policy: SyncPolicy): ReadonlyArray<string> =>
  policy.addons ?? [];
