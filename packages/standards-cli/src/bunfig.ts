import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from './github-settings-parse';
import {
  countMarkerLines,
  missingMarker,
  splitAt,
  type SplitFile,
} from './split-file';

// The shared lint rules and formatting of `bun lint` and `bun fmt`, and below
// the marker the repository's own overrides.
export const BUNFIG_FILE = 'bunfig.toml';
export const BUNFIG_LOCAL_MARKER = '# Project-specific settings';

// The lists that a table below the marker may extend. Later entries win.
const EXTENDABLE: ReadonlySet<string> = new Set([
  'lint.overrides',
  'fmt.overrides',
]);

type Table = Readonly<Record<string, unknown>>;

const parseToml = (text: string): Table | string => {
  try {
    const parsed: unknown = globalThis.Bun.TOML.parse(text);
    return isRecord(parsed) ? parsed : 'not a table';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

// The settings of the shared part that the whole file sets to something else.
const changedSettings = (
  shared: Table,
  whole: Table,
  parent = '',
): ReadonlyArray<string> =>
  Object.entries(shared).flatMap(([key, value]) => {
    const path = `${parent}${key}`;
    const actual = whole[key];
    if (isRecord(value) && isRecord(actual)) {
      return changedSettings(value, actual, `${path}.`);
    }
    const comparable =
      EXTENDABLE.has(path) && Array.isArray(value) && Array.isArray(actual)
        ? actual.slice(0, value.length)
        : actual;
    return isDeepStrictEqual(value, comparable) ? [] : [path];
  });

const verify = (head: string, text: string): ReadonlyArray<string> => {
  if (countMarkerLines(BUNFIG_LOCAL_MARKER, text) > 1) {
    return [
      `${BUNFIG_FILE} has more than one "${BUNFIG_LOCAL_MARKER}" line; keep only the one below the shared settings`,
    ];
  }
  const shared = parseToml(head);
  if (typeof shared === 'string') {
    return [
      `${BUNFIG_FILE} above "${BUNFIG_LOCAL_MARKER}" is not valid TOML: ${shared}`,
    ];
  }
  const whole = parseToml(text);
  if (typeof whole === 'string') {
    return [
      `${BUNFIG_FILE} is not valid TOML: ${whole}; TOML allows each table once, so change a shared setting below "${BUNFIG_LOCAL_MARKER}" in a [[lint.overrides]] or [[fmt.overrides]] block`,
    ];
  }
  return changedSettings(shared, whole).map(
    (path) =>
      `${BUNFIG_FILE} changes the shared setting ${path} below "${BUNFIG_LOCAL_MARKER}"; start this repository's own settings with a [[lint.overrides]] or [[fmt.overrides]] line, so no line continues a shared block`,
  );
};

export const BUNFIG_SPLIT: SplitFile = {
  rel: BUNFIG_FILE,
  marker: BUNFIG_LOCAL_MARKER,
  own: "this repository's own settings",
  verify,
};

export const inspectBunfig = (raw: string): ReadonlyArray<string> => {
  const split = splitAt(BUNFIG_SPLIT, raw);
  return split === null
    ? [missingMarker(BUNFIG_SPLIT)]
    : verify(split.head, raw);
};

export const bunfigProblems = async (
  consumer: string,
): Promise<ReadonlyArray<string>> => {
  const path = join(consumer, BUNFIG_FILE);
  return existsSync(path)
    ? inspectBunfig(await readFile(path, 'utf8'))
    : [`${BUNFIG_FILE} must exist; run \`bun standards sync\``];
};
