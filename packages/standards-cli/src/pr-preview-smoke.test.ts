// The preview build gives a smoke hook a database set up like the preview
// host's, and the add-on's smoke library runs the images the way the host
// does. These cases run the database step and the library against a docker
// stand-in that logs each call.

import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import {
  ACTUAL_UPSTREAM,
  cleanupTmpDirs,
  mkTmp,
  runProcess,
} from './cli-test-support';
import {
  ghFixtures,
  PR_PREVIEW_BUILD,
  runStep,
} from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const LIBRARY = join(ACTUAL_UPSTREAM, '.github/pr-preview-smoke/lib.sh');
const SOCKET_DIRECTORY = /^\/tmp\/pr-preview-postgres\.[A-Za-z0-9]{6}$/u;
const EXECUTABLE_MODE = 0o755;
const OCTAL = 8;
const PERMISSION_DIGITS = 3;
const SHIM_WAIT_MS = 5000;
const SHIM_POLL_MS = 20;

// Logs each call's arguments, one per line after a `call` line, copies the
// init scripts a database start mounts, fails each `docker run` while
// $CALLS.fail exists, and answers `docker port` and `docker inspect` the way
// a running container would.
const DOCKER = `#!/usr/bin/env bash
set -euo pipefail
{
  echo call
  printf '%s\\n' "$@"
} >>"$CALLS"
for argument in "$@"; do
  case "$argument" in
    *:/docker-entrypoint-initdb.d:ro)
      cp "\${argument%%:*}/1-pr-preview.sql" "$CALLS.sql"
      cp "\${argument%%:*}/2-pr-preview-hba.sh" "$CALLS.hba"
      ;;
  esac
done
if [ "$1" = run ] && [ -f "$CALLS.fail" ]; then
  exit 3
fi
case "$1" in
  port) echo 127.0.0.1:49153 ;;
  inspect) cat "$CALLS.state" 2>/dev/null || echo true ;;
esac
touch "$CALLS.done"
`;
// Checks the bound on each one-shot container and runs it.
const TIMEOUT = `#!/usr/bin/env bash
set -euo pipefail
[ "$1 $2" = '--signal=TERM --kill-after=15s' ]
printf 'timeout %s\\n' "$3" >>"$CALLS"
shift 3
exec "$@"
`;
// Fails until $CALLS.healthy exists, then answers like a health path.
const CURL = `#!/usr/bin/env bash
printf 'curl %s\\n' "\${*: -1}" >>"$CALLS"
[ -f "$CALLS.healthy" ] || exit 7
echo '{"status":"ok"}'
`;
const SLEEP = '#!/usr/bin/env bash\nexit 0\n';

// Splits the log into the arguments of each docker call.
const dockerCalls = (calls: string): ReadonlyArray<ReadonlyArray<string>> =>
  readFileSync(calls, 'utf8')
    .split('call\n')
    .slice(1)
    .map((call) =>
      call
        .split('\n')
        .filter((line) => line.length > 0 && !line.startsWith('timeout ')),
    );

// The database step starts docker in the background, so the stand-in may
// still be running when the step returns.
const waitFor = (path: string): void => {
  const pause = new Int32Array(
    new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  );
  const deadline = Date.now() + SHIM_WAIT_MS;
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`${path} never appeared`);
    }
    Atomics.wait(pause, 0, 0, SHIM_POLL_MS);
  }
};

const startDatabase = (extraRoles: string) => {
  const calls = join(mkTmp('pr-preview-smoke-calls-'), 'calls');
  const run = runStep(
    {
      file: PR_PREVIEW_BUILD,
      step: 'Start the preview database',
      cwd: mkTmp('pr-preview-smoke-repository-'),
      gh: ghFixtures(),
      env: [
        ['CALLS', calls],
        ['EXTRA_ROLES', extraRoles],
        ['POSTGRES_IMAGE', 'postgres:18-alpine'],
      ],
      tools: [['docker', DOCKER]],
    },
    process.env,
  );
  const socket = run.outputs.socket ?? '';
  if (SOCKET_DIRECTORY.test(socket)) {
    const mode = statSync(socket)
      .mode.toString(OCTAL)
      .slice(-PERMISSION_DIGITS);
    rmSync(socket, { recursive: true });
    return { ...run, calls, socket, mode };
  }
  return { ...run, calls, socket, mode: '' };
};

describe('pr-preview smoke database', () => {
  it('creates the owner, its database, and the extra roles', () => {
    const { result, outputs, calls, socket, mode } =
      startDatabase('app_agent select');

    expect(result.status).toBe(0);
    expect(socket).toMatch(SOCKET_DIRECTORY);
    expect(mode).toBe('777');
    expect(outputs.url).toBe(
      `postgresql://pr_preview_0@${socket.replaceAll('/', '%2F')}/pr_preview_0`,
    );
    waitFor(`${calls}.done`);
    expect(readFileSync(`${calls}.sql`, 'utf8')).toBe(
      [
        'CREATE ROLE pr_preview_0 LOGIN CONNECTION LIMIT 8;',
        'CREATE DATABASE pr_preview_0 OWNER pr_preview_0;',
        'CREATE ROLE "app_agent" NOLOGIN;',
        'CREATE ROLE "select" NOLOGIN;',
        '',
      ].join('\n'),
    );
  });

  it("runs the server like the preview host's, reachable only through the socket", () => {
    const { result, calls, socket } = startDatabase('');

    expect(result.status).toBe(0);
    waitFor(`${calls}.done`);
    const [call] = dockerCalls(calls);
    expect(call?.slice(0, 7)).toEqual([
      'run',
      '--detach',
      '--name',
      'pr-preview-postgres',
      '--network',
      'none',
      '--user',
    ]);
    const args = (call ?? []).join(' ');
    for (const part of [
      '--user 201000:201000 --group-add 200000',
      `--volume ${socket}:${socket} `,
      `-c unix_socket_directories=${socket},/var/run/postgresql`,
      '-c unix_socket_group=200000 -c unix_socket_permissions=0770',
      '-c listen_addresses= ',
      '-c max_connections=12',
      '-c statement_timeout=60s',
      '-c idle_in_transaction_session_timeout=60s',
      '--env POSTGRES_HOST_AUTH_METHOD=reject',
    ]) {
      expect(args).toContain(part);
    }
    expect(readFileSync(`${calls}.sql`, 'utf8')).toBe(
      'CREATE ROLE pr_preview_0 LOGIN CONNECTION LIMIT 8;\nCREATE DATABASE pr_preview_0 OWNER pr_preview_0;\n',
    );
  });

  it('lets only the owner log in once the setup is done', () => {
    const { result, calls } = startDatabase('');

    expect(result.status).toBe(0);
    waitFor(`${calls}.done`);
    const pgdata = mkTmp('pr-preview-smoke-pgdata-');
    writeFileSync(join(pgdata, 'pg_hba.conf'), 'local all all trust\n');
    const sourced = runProcess(
      'bash',
      pgdata,
      [
        '--noprofile',
        '--norc',
        '-eu',
        '-c',
        `. ${JSON.stringify(`${calls}.hba`)}`,
      ],
      { ...process.env, ...Object.fromEntries([['PGDATA', pgdata]]) },
    );

    expect(sourced.status).toBe(0);
    expect(readFileSync(join(pgdata, 'pg_hba.conf'), 'utf8')).toBe(
      'local all pr_preview_0 trust\n',
    );
  });
});

// Sources the library with the stand-ins first on PATH and runs the given
// commands after it.
const runLibrary = (commands: string, options: { healthy?: boolean } = {}) => {
  const directory = mkTmp('pr-preview-smoke-library-');
  const calls = join(directory, 'calls');
  const bin = mkTmp('pr-preview-smoke-bin-');
  for (const [name, script] of [
    ['docker', DOCKER],
    ['timeout', TIMEOUT],
    ['curl', CURL],
    ['sleep', SLEEP],
  ] as const) {
    writeFileSync(join(bin, name), script, { mode: EXECUTABLE_MODE });
  }
  if (options.healthy === true) {
    writeFileSync(`${calls}.healthy`, '');
  }
  const result = runProcess(
    'bash',
    directory,
    [
      '--noprofile',
      '--norc',
      '-euo',
      'pipefail',
      '-c',
      `source ${JSON.stringify(LIBRARY)}\n${commands}`,
    ],
    {
      ...process.env,
      ...Object.fromEntries([
        ['CALLS', calls],
        ['PATH', `${bin}:${process.env.PATH ?? ''}`],
        ['PR_PREVIEW_APP_IMAGE', 'pr-preview-app:build'],
        ['PR_PREVIEW_MIGRATION_IMAGE', 'pr-preview-app:build'],
        ['PR_PREVIEW_HEALTH_PATH', '/api/health'],
        ['PR_PREVIEW_DATABASE_SOCKET', '/tmp/pr-preview-postgres.abc123'],
        [
          'PR_PREVIEW_DATABASE_URL',
          'postgresql://pr_preview_0@%2Ftmp%2Fpr-preview-postgres.abc123/pr_preview_0',
        ],
      ]),
    },
  );
  return {
    result,
    calls,
    runs: existsSync(calls)
      ? dockerCalls(calls).filter((call) => call[0] === 'run')
      : [],
    log: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
  };
};

const HOST_CONSTRAINTS = [
  '--user=200000:200000',
  '--read-only',
  '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--pids-limit=128',
  '--no-healthcheck',
  '--env=HOME=/tmp',
];
const DATABASE = [
  '--volume=/tmp/pr-preview-postgres.abc123:/tmp/pr-preview-postgres.abc123:ro',
  '--env=DATABASE_URL=postgresql://pr_preview_0@%2Ftmp%2Fpr-preview-postgres.abc123/pr_preview_0',
];
const ONE_SHOT = [
  'run',
  '--rm',
  '--name',
  'pr-preview-smoke-one-shot',
  '--network=none',
  ...HOST_CONSTRAINTS,
  '--memory=384m',
  '--cpus=0.5',
  ...DATABASE,
];

describe('pr-preview smoke library', () => {
  it('migrates and seeds twice without a network, within the host deadlines', () => {
    const { result, runs, log } = runLibrary(
      'pr_preview_migrate_and_seed --env=TZ=Europe/Berlin -- bun run db:migrate',
    );

    expect(result.status).toBe(0);
    const migrate = [
      ...ONE_SHOT,
      '--env=TZ=Europe/Berlin',
      'pr-preview-app:build',
      'bun',
      'run',
      'db:migrate',
    ];
    const seed = [
      ...ONE_SHOT,
      '--env=TZ=Europe/Berlin',
      'pr-preview-app:build',
      'bun',
      'run',
      '--if-present',
      'db:seed:preview',
    ];
    expect(runs).toEqual([migrate, seed, migrate, seed]);
    expect(
      log.split('\n').filter((line) => line.startsWith('timeout ')),
    ).toEqual(['timeout 300s', 'timeout 120s', 'timeout 300s', 'timeout 120s']);
  });

  it('stops at a failed migration even when a hook calls it in a condition', () => {
    const { result, runs } = runLibrary(
      [
        'touch "$CALLS.fail"',
        'if pr_preview_migrate_and_seed -- bun run db:migrate; then echo migrated; else echo "failed $?"; fi',
      ].join('\n'),
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('failed 3\n');
    expect(runs).toHaveLength(1);
  });

  it('refuses a one-shot command without its separator', () => {
    const { result, runs } = runLibrary(
      'pr_preview_one_shot 10s bun run db:migrate',
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      'pr_preview_one_shot needs -- and a command',
    );
    expect(runs).toEqual([]);
  });

  it('starts the app as the host does and waits for its health path', () => {
    const { result, runs, log } = runLibrary(
      [
        'pr_preview_start_app 768m --env=APP_URL=https://1.pr.example.com',
        'pr_preview_wait_healthy',
        'echo "url=$pr_preview_app_url answer=$pr_preview_health_response"',
      ].join('\n'),
      { healthy: true },
    );

    expect(result.status).toBe(0);
    expect(runs).toEqual([
      [
        'run',
        '--detach',
        '--name',
        'pr-preview-smoke-app',
        '--publish',
        '127.0.0.1::3000',
        ...HOST_CONSTRAINTS,
        '--memory=768m',
        '--cpus=0.75',
        '--sysctl=net.ipv6.conf.all.disable_ipv6=1',
        '--env=NODE_ENV=production',
        '--env=PORT=3000',
        ...DATABASE,
        '--env=APP_URL=https://1.pr.example.com',
        'pr-preview-app:build',
      ],
    ]);
    expect(log).toContain('curl http://127.0.0.1:49153/api/health\n');
    expect(result.stdout).toContain(
      'url=http://127.0.0.1:49153 answer={"status":"ok"}',
    );
  });

  it('fails once the app stops before it is healthy', () => {
    const { result, calls } = runLibrary(
      [
        'pr_preview_start_app 768m',
        'echo false >"$CALLS.state"',
        'pr_preview_wait_healthy',
      ].join('\n'),
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      '::error::The preview app stopped before it answered /api/health',
    );
    expect(readFileSync(calls, 'utf8')).toContain('logs\npr-preview-smoke-app');
  });
});
