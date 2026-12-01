// Runs the pr-preview add-on's shell steps outside GitHub Actions, against a
// `gh` stand-in that answers API reads from fixture files.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import {
  ACTUAL_UPSTREAM,
  mkTmp,
  type RunResult,
  runProcess,
  write,
  yamlRunScript,
} from './cli-test-support';
import { type Json, snakeCase } from './standards-workflow-test-support';

export const PR_PREVIEW_BUILDX_ACTION = join(
  ACTUAL_UPSTREAM,
  '.github/actions/pr-preview-buildx/action.yml',
);
export const PR_PREVIEW_CONFIG_ACTION = join(
  ACTUAL_UPSTREAM,
  '.github/actions/pr-preview-config/action.yml',
);
export const PR_PREVIEW_SSH_ACTION = join(
  ACTUAL_UPSTREAM,
  '.github/actions/pr-preview-ssh/action.yml',
);
export const PR_PREVIEW_BUILD = join(
  ACTUAL_UPSTREAM,
  '.github/workflows/pr-preview-build.yml',
);
export const PR_PREVIEW_DEPLOY = join(
  ACTUAL_UPSTREAM,
  '.github/workflows/pr-preview-deploy.yml',
);

// Answers `gh api <path>` from the fixture file named after the path, fails
// like gh does on a 404 when there is none, applies --jq, and logs each
// request that changes something instead of answering it. A GET request's -f
// fields become its query string. With --paginate it serves the pages <file>,
// <file>.2, and so on, and fails at a page <file>.N.fail. A read fails once
// while <file>.failonce exists, and always while <file>.fail does.
const GH_SHIM = `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ]
shift
path=
jq_filter=
method=GET
paginate=false
fields=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --jq) jq_filter=$2; shift 2 ;;
    --method|-X) method=$2; shift 2 ;;
    --paginate) paginate=true; shift ;;
    -f) fields+=("$2"); shift 2 ;;
    *) path=$1; shift ;;
  esac
done
if [ "$method" != GET ]; then
  printf '%s %s\\n' "$method" "$path" >>"$GH_FIXTURES/calls.log"
  for field in "\${fields[@]}"; do
    printf '%s\\n' "$field" >>"$GH_FIXTURES/bodies.log"
  done
  exit 0
fi
for field in "\${fields[@]}"; do
  case "$path" in
    *\\?*) path+="&$field" ;;
    *) path+="?$field" ;;
  esac
done
base="$GH_FIXTURES/$(printf '%s' "$path" | tr -c 'A-Za-z0-9' '_')"
file=$base
if [ -f "$base.failonce" ] || [ -f "$base.fail" ]; then
  rm -f "$base.failonce"
  echo "gh: Server Error (HTTP 502)" >&2
  exit 1
fi
if [ ! -f "$file" ]; then
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
page=1
while :; do
  if [ -n "$jq_filter" ]; then
    jq -r "$jq_filter" "$file"
  else
    cat "$file"
  fi
  [ "$paginate" = true ] || break
  page=$((page + 1))
  if [ -f "$base.$page.fail" ]; then
    echo "gh: Server Error (HTTP 502)" >&2
    exit 1
  fi
  file="$base.$page"
  [ -f "$file" ] || break
done
`;

const EXECUTABLE_MODE = 0o755;
const PATH_SEPARATOR = /[^A-Za-z0-9]/gu;

export type GhFixtures = {
  readonly dir: string;
  // Fixtures are written in camelCase and served in GitHub's snake_case.
  readonly set: (path: string, body: Json | Uint8Array) => void;
  // Serves a later page of a paginated read, or fails at it.
  readonly page: (path: string, page: number, body: Json | 'fail') => void;
  // Fails a read once, or every time.
  readonly fail: (path: string, mode: 'once' | 'always') => void;
  readonly calls: () => ReadonlyArray<string>;
  readonly bodies: () => string;
};

const readLog = (path: string): string =>
  existsSync(path) ? readFileSync(path, 'utf8') : '';

export const ghFixtures = (): GhFixtures => {
  const dir = mkTmp('pr-preview-gh-');
  return {
    dir,
    set: (path, body) => {
      writeFileSync(
        join(dir, path.replace(PATH_SEPARATOR, '_')),
        body instanceof Uint8Array ? body : JSON.stringify(snakeCase(body)),
      );
    },
    fail: (path, mode) => {
      const file = join(dir, path.replace(PATH_SEPARATOR, '_'));
      writeFileSync(mode === 'once' ? `${file}.failonce` : `${file}.fail`, '');
    },
    page: (path, page, body) => {
      const file = join(dir, `${path.replace(PATH_SEPARATOR, '_')}.${page}`);
      if (body === 'fail') {
        writeFileSync(`${file}.fail`, '');
      } else {
        writeFileSync(file, JSON.stringify(snakeCase(body)));
      }
    },
    calls: () =>
      readLog(join(dir, 'calls.log'))
        .split('\n')
        .filter((line) => line.length > 0),
    bodies: () => readLog(join(dir, 'bodies.log')),
  };
};

export type StepRun = {
  readonly result: RunResult;
  readonly outputs: Readonly<Record<string, string>>;
};

// Runs one step's script the way GitHub runs a bash step, with the gh
// stand-in first on PATH. Later output lines win, as in GitHub Actions.
export const runStep = (
  {
    file,
    step,
    cwd,
    gh,
    env,
    transform = (script) => script,
    tools = [],
  }: {
    readonly file: string;
    readonly step: string;
    readonly cwd: string;
    readonly gh: GhFixtures;
    readonly env: ReadonlyArray<readonly [string, string]>;
    // Rewrites the script first, such as to lower a size limit.
    readonly transform?: (script: string) => string;
    // More stand-in commands, by name, next to gh.
    readonly tools?: ReadonlyArray<readonly [string, string]>;
  },
  baseEnv: Readonly<Record<string, string | undefined>>,
): StepRun => {
  const bin = mkTmp('pr-preview-bin-');
  for (const [name, script] of [['gh', GH_SHIM] as const, ...tools]) {
    write(bin, name, script);
    chmodSync(join(bin, name), EXECUTABLE_MODE);
  }
  const output = join(mkTmp('pr-preview-output-'), 'github-output');
  const result = runProcess(
    'bash',
    cwd,
    [
      '--noprofile',
      '--norc',
      '-eo',
      'pipefail',
      '-c',
      transform(yamlRunScript(file, step)),
    ],
    {
      ...baseEnv,
      ...Object.fromEntries([
        ...env,
        ['GH_FIXTURES', gh.dir],
        ['GITHUB_OUTPUT', output],
        ['PATH', `${bin}:${baseEnv.PATH ?? ''}`],
        ['RUNNER_TEMP', mkTmp('pr-preview-runner-temp-')],
      ]),
    },
  );
  const outputs: Record<string, string> = {};
  for (const line of readLog(output).split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) {
      outputs[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return { result, outputs };
};

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

const U16 = 2;
const U32 = 4;
const ZIP_VERSION = 20;
const LOCAL_SIGNATURE = 0x04_03_4b_50;
const CENTRAL_SIGNATURE = 0x02_01_4b_50;
const END_SIGNATURE = 0x06_05_4b_50;

// Little-endian fields of the given byte widths, in order.
const pack = (
  fields: ReadonlyArray<readonly [typeof U16 | typeof U32, number]>,
): Uint8Array => {
  const bytes = new Uint8Array(
    fields.reduce((size, [width]) => size + width, 0),
  );
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const [width, value] of fields) {
    if (width === U16) {
      view.setUint16(offset, value, true);
    } else {
      view.setUint32(offset, value, true);
    }
    offset += width;
  }
  return bytes;
};

// A stored (uncompressed) zip archive, the shape GitHub serves an artifact in.
export const zipArchive = (
  entries: ReadonlyArray<readonly [string, Uint8Array]>,
): Uint8Array => {
  const locals: Array<Uint8Array> = [];
  const centrals: Array<Uint8Array> = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = new TextEncoder().encode(name);
    // Version needed, flags, method, time, date, CRC-32, compressed size,
    // size, and name length, which local and central headers share.
    const shared = [
      [U16, ZIP_VERSION],
      [U16, 0],
      [U16, 0],
      [U16, 0],
      [U16, 0],
      [U32, crc32(data)],
      [U32, data.length],
      [U32, data.length],
      [U16, nameBytes.length],
    ] as const;
    const local = Buffer.concat([
      pack([[U32, LOCAL_SIGNATURE], ...shared, [U16, 0]]),
      nameBytes,
      data,
    ]);
    // Extra length, comment length, disk, internal and external attributes,
    // and the local header's offset.
    centrals.push(
      Buffer.concat([
        pack([
          [U32, CENTRAL_SIGNATURE],
          [U16, ZIP_VERSION],
          ...shared,
          [U16, 0],
          [U16, 0],
          [U16, 0],
          [U16, 0],
          [U32, 0],
          [U32, offset],
        ]),
        nameBytes,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  return Buffer.concat([
    ...locals,
    central,
    pack([
      [U32, END_SIGNATURE],
      [U16, 0],
      [U16, 0],
      [U16, entries.length],
      [U16, entries.length],
      [U32, central.length],
      [U32, offset],
      [U16, 0],
    ]),
  ]);
};

export type PreviewImage = {
  readonly tag: string;
  readonly extraTags?: ReadonlyArray<string>;
  readonly architecture?: string;
  readonly labels: Readonly<Record<string, string>>;
};

export type ArchiveShape = {
  // OCI index.json and legacy repositories contents, which `docker load`
  // also reads names from.
  readonly index?: Json;
  readonly repositories?: Json;
  readonly extraMembers?: ReadonlyArray<readonly [string, string]>;
  // A member that the archive holds twice.
  readonly duplicate?: string;
};

// A gzipped image archive in the layout `docker image save` writes with the
// containerd image store: a manifest.json that names each image's config blob.
export const imageArchive = (
  images: ReadonlyArray<PreviewImage>,
  baseEnv: Readonly<Record<string, string | undefined>>,
  shape: ArchiveShape = {},
): { readonly archive: Uint8Array; readonly ids: ReadonlyArray<string> } => {
  const dir = mkTmp('pr-preview-images-');
  const ids: Array<string> = [];
  const manifest = images.map((image) => {
    // Docker's archive format names its fields in PascalCase.
    const config = JSON.stringify({
      architecture: image.architecture ?? 'amd64',
      os: 'linux',
      config: Object.fromEntries([['Labels', image.labels]]),
    });
    const hex = sha256Hex(config);
    write(dir, `blobs/sha256/${hex}`, config);
    ids.push(`sha256:${hex}`);
    return Object.fromEntries([
      ['Config', `blobs/sha256/${hex}`],
      ['RepoTags', [image.tag, ...(image.extraTags ?? [])]],
      ['Layers', []],
    ]);
  });
  write(dir, 'manifest.json', JSON.stringify(manifest));
  const members = ['manifest.json', 'blobs'];
  const extras: ReadonlyArray<readonly [string, string]> = [
    ...(shape.index === undefined
      ? []
      : [['index.json', JSON.stringify(shape.index)] as const]),
    ...(shape.repositories === undefined
      ? []
      : [['repositories', JSON.stringify(shape.repositories)] as const]),
    ...(shape.extraMembers ?? []),
  ];
  for (const [name, content] of extras) {
    write(dir, name, content);
    members.push(name);
  }
  if (shape.duplicate !== undefined) {
    members.push(shape.duplicate);
  }
  const tar = runProcess(
    'tar',
    dir,
    ['--create', '--gzip', '--file', 'images.tar.gz', ...members],
    baseEnv,
  );
  if (tar.status !== 0) {
    throw new Error(`tar failed: ${tar.stderr}`);
  }
  return { archive: readFileSync(join(dir, 'images.tar.gz')), ids };
};
