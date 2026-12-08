import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parse } from 'yaml';
import {
  ACTUAL_UPSTREAM,
  cleanupTmpDirs,
  mkTmp,
  runProcess,
  write,
  yamlRunScript,
} from './cli-test-support';

const WORKFLOW = join(ACTUAL_UPSTREAM, '.github/workflows/standards.yml');
const REQUEST_STEP = 'Request stale cache publication';
const EXECUTABLE_MODE = 0o755;
const SHA_LENGTH = 40;
const SECONDS_PER_HOUR = 3600;
const MILLISECONDS_PER_SECOND = 1000;
const FRESH_TURBO_HOURS = 0.25;
const STALE_TURBO_HOURS = 2;
// GitHub's comparison lists at most this many changed files.
const COMPARISON_FILE_LIMIT = 300;
const REPOSITORY = 'owner/repo';
const REF = 'refs/heads/main';
const SHA = 'e'.repeat(SHA_LENGTH);
const SNAPSHOT_SHA = 'f'.repeat(SHA_LENGTH);
const LOCK_HASH = 'd'.repeat(SHA_LENGTH);
const ENDPOINT_SEPARATOR = /[^A-Za-z0-9]/gu;
const DISPATCH = `POST repos/${REPOSITORY}/actions/workflows/standards.yml/dispatches ref=main\n`;
// GitHub serves cache lists and comparisons in snake_case.
const field = {
  caches: 'actions_caches',
  createdAt: 'created_at',
  previousFilename: 'previous_filename',
} as const;

const hoursAgo = (hours: number): string =>
  new Date(
    Date.now() - hours * SECONDS_PER_HOUR * MILLISECONDS_PER_SECOND,
  ).toISOString();

const cacheList = (
  keys: ReadonlyArray<string>,
  createdAt = hoursAgo(FRESH_TURBO_HOURS),
) => ({
  [field.caches]: keys.map((key) => ({ [field.createdAt]: createdAt, key })),
});

const COMPARE_ENDPOINT = `repos/${REPOSITORY}/compare/${SNAPSHOT_SHA}...${SHA}`;

// A pair lists a renamed file as its new and its previous name.
const comparison = (
  files: ReadonlyArray<string | readonly [string, string]>,
  status = 'ahead',
) => ({
  files: files.map((file) =>
    typeof file === 'string'
      ? { filename: file }
      : { filename: file[0], [field.previousFilename]: file[1] },
  ),
  status,
});

const cachesEndpoint = (prefix: string): string =>
  `repos/${REPOSITORY}/actions/caches?ref=${REF}&key=${prefix}&per_page=100`;

const currentCaches = (): Record<string, unknown> => ({
  [cachesEndpoint('bun-packages-v2-')]: cacheList([
    'bun-packages-v2-Linux-X64-old',
    `bun-packages-v2-Linux-X64-${LOCK_HASH}`,
  ]),
  [cachesEndpoint('playwright-v2-')]: cacheList([]),
  [cachesEndpoint('turbo-trusted-v2-')]: cacheList([
    `turbo-trusted-v2-Linux-X64-${SNAPSHOT_SHA}`,
  ]),
  [COMPARE_ENDPOINT]: comparison(['apps/web/src/page.tsx']),
});

// Serves cache lists from fixtures and records workflow dispatches.
const GH_STUB = `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] || exit 2
shift
method=GET
endpoint=
fields=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --paginate) ;;
    --method) method=$2; shift ;;
    -f) fields="$fields $2"; shift ;;
    -*) echo "unexpected gh flag $1" >&2; exit 2 ;;
    *) endpoint=$1 ;;
  esac
  shift
done
if [ "$method" = POST ]; then
  [ ! -f "$FIXTURE/refuse-dispatch" ] || { echo "HTTP 403: $endpoint" >&2; exit 1; }
  echo "POST $endpoint$fields" >> "$FIXTURE/dispatches"
  exit 0
fi
file="$FIXTURE/api/$(printf '%s' "$endpoint" | tr -c 'A-Za-z0-9' '_').json"
[ -f "$file" ] || { echo "HTTP 404: $endpoint" >&2; exit 1; }
cat "$file"
`;

const requestEnvironment = (): Record<string, string> => {
  const workflow = parse(readFileSync(WORKFLOW, 'utf8')) as {
    jobs: {
      reuse: { steps: Array<{ name?: string; env?: Record<string, string> }> };
    };
  };
  const env = workflow.jobs.reuse.steps.find(
    (step) => step.name === REQUEST_STEP,
  )?.env;
  if (env === undefined) {
    throw new Error(`${REQUEST_STEP} must declare its environment`);
  }
  return Object.fromEntries(
    Object.entries(env).filter(([, value]) => !value.includes('${{')),
  );
};

const request = (
  api: Record<string, unknown>,
  {
    lockHash = LOCK_HASH,
    policy,
    refuseDispatch = false,
    turbo,
  }: {
    readonly lockHash?: string;
    readonly policy?: string;
    readonly refuseDispatch?: boolean;
    readonly turbo?: string;
  } = {},
) => {
  const fixture = mkTmp('standards-cache-publication-');
  if (policy !== undefined) {
    write(fixture, 'sync-standards.local.json', policy);
  }
  if (turbo !== undefined) {
    write(fixture, 'turbo.json', turbo);
  }
  for (const [endpoint, body] of Object.entries(api)) {
    write(
      fixture,
      `api/${endpoint.replace(ENDPOINT_SEPARATOR, '_')}.json`,
      JSON.stringify(body),
    );
  }
  if (refuseDispatch) {
    write(fixture, 'refuse-dispatch', '');
  }
  write(fixture, 'bin/gh', GH_STUB);
  chmodSync(join(fixture, 'bin/gh'), EXECUTABLE_MODE);
  const result = runProcess(
    'bash',
    fixture,
    ['-euo', 'pipefail', '-c', yamlRunScript(WORKFLOW, REQUEST_STEP)],
    {
      ...process.env,
      ...requestEnvironment(),
      ...Object.fromEntries([
        ['FIXTURE', fixture],
        ['LOCK_HASH', lockHash],
        ['PATH', `${join(fixture, 'bin')}:${process.env.PATH ?? ''}`],
        ['REF', REF],
        ['REPOSITORY', REPOSITORY],
        ['SHA', SHA],
      ]),
    },
  );
  const dispatchesPath = join(fixture, 'dispatches');
  return {
    dispatches: existsSync(dispatchesPath)
      ? readFileSync(dispatchesPath, 'utf8')
      : '',
    status: result.status,
  };
};

const without = (
  api: Record<string, unknown>,
  endpoint: string,
): Record<string, unknown> =>
  Object.fromEntries(Object.entries(api).filter(([key]) => key !== endpoint));

afterEach(cleanupTmpDirs);

describe('stale cache publication request', () => {
  it('requests nothing while every trusted snapshot is current', () => {
    expect(request(currentCaches())).toEqual({ dispatches: '', status: 0 });
  });

  it('accepts Playwright snapshots for the current lock', () => {
    expect(
      request({
        ...currentCaches(),
        [cachesEndpoint('playwright-v2-')]: cacheList([
          `playwright-v2-Linux-X64-${LOCK_HASH}`,
        ]),
      }),
    ).toEqual({ dispatches: '', status: 0 });
  });

  it.each([
    [
      'no Bun snapshot for the current lock',
      {
        [cachesEndpoint('bun-packages-v2-')]: cacheList([
          'bun-packages-v2-Linux-X64-old',
        ]),
      },
    ],
    [
      'Playwright snapshots only for another lock',
      {
        [cachesEndpoint('playwright-v2-')]: cacheList([
          'playwright-v2-Linux-X64-old',
        ]),
      },
    ],
    [
      'no Turbo snapshot',
      { [cachesEndpoint('turbo-trusted-v2-')]: cacheList([]) },
    ],
    [
      'a stale Turbo snapshot',
      {
        [cachesEndpoint('turbo-trusted-v2-')]: cacheList(
          [`turbo-trusted-v2-Linux-X64-${SNAPSHOT_SHA}`],
          hoursAgo(STALE_TURBO_HOURS),
        ),
      },
    ],
  ])('dispatches one main gate run for %s', (_label, overrides) => {
    expect(request({ ...currentCaches(), ...overrides })).toEqual({
      dispatches: DISPATCH,
      status: 0,
    });
  });
});

// The comment line checks that a turbo.json with comments, which Turbo
// accepts and jq does not, still yields its global dependencies.
const TURBO_CONFIG = `{
  // Every task depends on the shared lint configuration.
  "globalDependencies": ["biome.jsonc", "patches/**", "**/.env.ci", "configs/**/*.json", "**/teams/**/shared.json", "$TURBO_ROOT$/tsconfig.base.json"]
}
`;

describe('stale cache publication after changes to global Turbo inputs', () => {
  it.each([
    ['a package manifest', 'apps/web/package.json'],
    // Only root tasks and tasks that list it as an input hash it.
    ['the root package.json', 'package.json'],
    ['a file that only resembles a global input', 'apps/web/biome.jsonc'],
    ['a file outside every global pattern', 'packages/ui/src/patches.ts'],
  ])('requests nothing for a change to %s', (_label, file) => {
    expect(
      request(
        { ...currentCaches(), [COMPARE_ENDPOINT]: comparison([file]) },
        { turbo: TURBO_CONFIG },
      ),
    ).toEqual({ dispatches: '', status: 0 });
  });

  it.each([
    ['turbo.json', ['turbo.json']],
    ['a listed global dependency', ['biome.jsonc']],
    ['a global dependency under $TURBO_ROOT$', ['tsconfig.base.json']],
    ['a file under a global glob', ['patches/next/fix.patch']],
    ['a root file matching a `**/` glob', ['.env.ci']],
    ['a nested file matching a `**/` glob', ['apps/web/.env.ci']],
    ['a file matching an inner `**/` with no directory', ['configs/a.json']],
    ['a file matching an inner `**/` with directories', ['configs/b/a.json']],
    [
      'a root file matching leading and inner `**/` globs',
      ['teams/blue/shared.json'],
    ],
    [
      'a global dependency renamed away',
      [['biome.json', 'biome.jsonc'] as const],
    ],
  ])('dispatches one main gate run after a change to %s', (_label, files) => {
    expect(
      request(
        { ...currentCaches(), [COMPARE_ENDPOINT]: comparison(files) },
        { turbo: TURBO_CONFIG },
      ),
    ).toEqual({ dispatches: DISPATCH, status: 0 });
  });

  it.each([
    ['turbo.json has no readable global dependencies', {}, 'not json\n'],
    [
      "the snapshot's commit is not an ancestor",
      { [COMPARE_ENDPOINT]: comparison([], 'diverged') },
      TURBO_CONFIG,
    ],
    [
      'GitHub may have left changed files unlisted',
      {
        [COMPARE_ENDPOINT]: comparison(
          Array.from(
            { length: COMPARISON_FILE_LIMIT },
            (_, index) => `apps/web/src/${index}.ts`,
          ),
        ),
      },
      TURBO_CONFIG,
    ],
  ])('dispatches one main gate run when %s', (_label, overrides, turbo) => {
    expect(request({ ...currentCaches(), ...overrides }, { turbo })).toEqual({
      dispatches: DISPATCH,
      status: 0,
    });
  });
});

describe('stale cache publication by payload', () => {
  it('requests nothing for a repository on the core payload', () => {
    expect(
      request({}, { lockHash: '', policy: '{ "payload": "core" }\n' }),
    ).toEqual({ dispatches: '', status: 0 });
  });

  it.each([
    ['the Bun payload', '{ "payload": "bun" }\n'],
    ['a policy without a payload', '{ "autoSync": false }\n'],
    ['an unreadable policy', 'not json\n'],
  ])('checks the Bun caches for %s', (_label, policy) => {
    expect(
      request(
        {
          ...currentCaches(),
          [cachesEndpoint('turbo-trusted-v2-')]: cacheList([]),
        },
        { policy },
      ),
    ).toEqual({ dispatches: DISPATCH, status: 0 });
  });
});

describe('stale cache publication request errors', () => {
  it('fails without dispatching when a cache lookup fails', () => {
    const result = request(
      without(currentCaches(), cachesEndpoint('turbo-trusted-v2-')),
    );
    expect(result).toEqual({ dispatches: '', status: 1 });
  });

  it('fails without dispatching when the comparison fails', () => {
    expect(request(without(currentCaches(), COMPARE_ENDPOINT))).toEqual({
      dispatches: '',
      status: 1,
    });
  });

  it('fails without dispatching when the lockfile hash is missing', () => {
    expect(request(currentCaches(), { lockHash: '' })).toEqual({
      dispatches: '',
      status: 1,
    });
  });

  it('fails when GitHub refuses the dispatch', () => {
    const result = request(
      {
        ...currentCaches(),
        [cachesEndpoint('turbo-trusted-v2-')]: cacheList([]),
      },
      { refuseDispatch: true },
    );
    expect(result.status).not.toBe(0);
  });
});
