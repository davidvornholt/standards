// The PATH stubs of the app-release action harness for uname, curl, sha256sum,
// the downloaded sops binary, ssh, and docker, and the reader of the calls they
// record. The curl stub also serves fake registries for image-blobs.sh from
// $FAKE_DATA/registry/<repository>/<digest>.

import { chmodSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { write } from './cli-test-support';

const EXECUTABLE_MODE = 0o755;

export type StubCall = {
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
  readonly files: Readonly<Record<string, string>>;
};

// Every stub stores its argv (NUL-separated), stdin, and any extra captured
// files as <tool>.<call number>.<name> in the calls directory. The stubs use
// shell builtins only, so a scenario costs few processes on a loaded runner.
const recordCall = (tool: string): ReadonlyArray<string> => [
  'index=0',
  `while [ -e "$CALLS/${tool}.$index.args" ]; do index=$((index + 1)); done`,
  `call="$CALLS/${tool}.$index"`,
  'printf "%s\\0" "$@" >"$call.args"',
];
const RECORD_STDIN = [
  'stdin=""',
  'IFS= read -r -d "" stdin || true',
  'printf "%s" "$stdin" >"$call.stdin"',
];
// Prints a file without starting cat.
const PRINT_FILE =
  'print_file() { local content=""; IFS= read -r -d "" content <"$1" || true; printf "%s" "$content"; }';

const STUBS: Readonly<Record<string, ReadonlyArray<string>>> = {
  uname: ['printf "%s\\n" x86_64'],
  // Serves the sops download, OIDC, and fake registries on any host whose
  // manifests and blobs are files in $FAKE_DATA/registry/<repository>/<digest>.
  // Their challenge names https://<host>/token unless $FAKE_DATA/registry-realm
  // names another realm.
  curl: [
    ...recordCall('curl'),
    PRINT_FILE,
    'output=""; headers=""; write_out=""; head=false; previous=""',
    'for argument; do',
    '  case "$previous" in -sSfLo | -o) output=$argument ;; -D) headers=$argument ;; -w) write_out=$argument ;; esac',
    '  if [ "$argument" = -I ]; then head=true; fi',
    '  previous=$argument',
    'done',
    'for url; do :; done',
    'case "$url" in',
    '  https://github.com/getsops/sops/releases/download/*) print_file "$FAKE_SOPS" >"$output" ;;',
    '  "$ACTIONS_ID_TOKEN_REQUEST_URL"*)',
    ...RECORD_STDIN.map((line) => `    ${line}`),
    '    print_file "$FAKE_DATA/oidc-response"',
    '    exit "$FAKE_OIDC_STATUS" ;;',
    '  https://*/token)',
    ...RECORD_STDIN.map((line) => `    ${line}`),
    '    printf "%s" "{\\"token\\":\\"$FAKE_REGISTRY_BEARER\\"}" ;;',
    '  https://*/v2/*)',
    "    host=$(printf '%s' \"$url\" | sed -E 's#^https://([^/]+)/.*$#\\1#')",
    "    repository=$(printf '%s' \"$url\" | sed -E 's#^https://[^/]+/v2/(.*)/(manifests|blobs)/[^/]*$#\\1#')",
    '    realm="https://$host/token"',
    '    if [ -f "$FAKE_DATA/registry-realm" ]; then realm=$(print_file "$FAKE_DATA/registry-realm"); fi',
    '    digest=$(basename "$url")',
    '    if [ "$head" = true ]; then',
    '      printf "%s\\r\\n" "HTTP/2 401" "www-authenticate: Bearer realm=\\"$realm\\",service=\\"$host\\",scope=\\"repository:$repository:pull\\"" >"$headers"',
    '      printf "%s" 401',
    '      exit 0',
    '    fi',
    '    [ -f "$FAKE_DATA/registry/$repository/$digest" ] || exit 22',
    '    print_file "$FAKE_DATA/registry/$repository/$digest" >"$output" ;;',
    '  *) exit 7 ;;',
    'esac',
    ': "$write_out"',
  ],
  // image-blobs.sh hashes what it downloads with the real sha256sum.
  sha256sum: [
    `if [ "\${1-}" != --check ]; then PATH=\${PATH#*:} exec sha256sum "$@"; fi`,
    'read -r digest target',
    '[[ "$digest" =~ ^[a-f0-9]{64}$ ]] || exit 1',
    '[ "$target" = "$APP_RELEASE_WORK_DIR/sops" ] || exit 1',
    'IFS= read -r -d "" actual <"$target" || true',
    'IFS= read -r -d "" expected <"$FAKE_SOPS" || true',
    '[ "$actual" = "$expected" ] || exit 1',
  ],
  // The argv assertions pin -i and UserKnownHostsFile to these two files. The
  // stdin file holds the token line; the blobs file lists the names in the tar
  // stream that follows it.
  ssh: [
    ...recordCall('ssh'),
    'line=""',
    'IFS= read -r line || true',
    'printf "%s\\n" "$line" >"$call.stdin"',
    'cat >"$call.stream"',
    'if [ -s "$call.stream" ]; then tar -tf "$call.stream" >"$call.blobs"; fi',
    'rm -f "$call.stream"',
    PRINT_FILE,
    'print_file "$APP_RELEASE_WORK_DIR/id" >"$call.key"',
    'stat -c %a "$APP_RELEASE_WORK_DIR/id" >"$call.key-mode"',
    'print_file "$APP_RELEASE_WORK_DIR/known_hosts" >"$call.known-hosts"',
    'export -p >"$call.env"',
    'print_file "$FAKE_DATA/ssh-output.$index"',
    'echo "host stderr line" >&2',
    'IFS= read -r status <"$FAKE_DATA/ssh-status.$index"',
    'exit "$status"',
  ],
  docker: [
    ...recordCall('docker'),
    'if [ "$1" = login ]; then',
    ...RECORD_STDIN.map((line) => `  ${line}`),
    'fi',
    'export -p >"$call.env"',
    'printf "%s" "$DOCKER_CONFIG" >"$call.docker-config"',
    'if [ "$1" = login ] && [ "$FAKE_DOCKER_FAIL_ON" = login ]; then exit 1; fi',
    'if [ "$1" = buildx ] && [ "$FAKE_DOCKER_FAIL_ON" = imagetools ]; then exit 1; fi',
  ],
};

const FAKE_SOPS = [
  ...recordCall('sops'),
  PRINT_FILE,
  'printf "%s" "$SOPS_AGE_KEY" >"$call.age-key"',
  'if [ "$FAKE_SOPS_STATUS" -ne 0 ]; then exit "$FAKE_SOPS_STATUS"; fi',
  'print_file "$FAKE_DATA/sops-output"',
];

const shim = (path: string, body: ReadonlyArray<string>, root: string) => {
  write(
    root,
    path,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `[ -z "\${APP_RELEASE_GITHUB_TOKEN+x}\${release_api_token+x}" ] || exit 97`,
      ...body,
      '',
    ].join('\n'),
  );
  chmodSync(join(root, path), EXECUTABLE_MODE);
};

const CALL_FILE = /^(?<tool>[a-z0-9]+)\.(?<index>\d+)\.(?<name>[a-z-]+)$/u;

// Reads every recorded call up front, so a run stays inspectable after its
// fixture directory is gone.
export const readCalls = (
  callsDir: string,
): ReadonlyMap<string, ReadonlyArray<StubCall>> => {
  const files = new Map<string, Record<string, string>>();
  for (const entry of readdirSync(callsDir)) {
    const groups = CALL_FILE.exec(entry)?.groups;
    if (groups?.tool === undefined || groups.name === undefined) {
      throw new Error(`unexpected stub call file ${entry}`);
    }
    const key = `${groups.tool}.${groups.index}`;
    const callFiles = files.get(key) ?? {};
    callFiles[groups.name] = readFileSync(join(callsDir, entry), 'utf8');
    files.set(key, callFiles);
  }
  const calls = new Map<string, Array<StubCall>>();
  const keys = [...files.keys()].sort((left, right) =>
    left.localeCompare(right, 'en', { numeric: true }),
  );
  for (const key of keys) {
    const callFiles = files.get(key) ?? {};
    const { args = '', stdin = '' } = callFiles;
    const tool = key.slice(0, key.indexOf('.'));
    calls.set(tool, [
      ...(calls.get(tool) ?? []),
      { args: args.split('\0').slice(0, -1), stdin, files: callFiles },
    ]);
  }
  return calls;
};

export const installStubs = (root: string) => {
  for (const [name, body] of Object.entries(STUBS)) {
    shim(`bin/${name}`, body, root);
  }
  shim('fake-sops/sops', FAKE_SOPS, root);
};
