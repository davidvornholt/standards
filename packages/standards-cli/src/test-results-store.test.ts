// The server and the start step of .github/actions/test-results-store, run
// against an S3 bucket that lives in this process.

import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { file, serve, type Server, spawn, version } from 'bun';
import {
  createHandler,
  type ResultStore,
} from '../../../.github/actions/test-results-store/server.ts';
import {
  cleanupTmpDirs,
  mkTmp,
  runProcess,
  write,
  yamlRunScript,
} from './cli-test-support';
import { ACTUAL_UPSTREAM } from './repository-test-support';

const ACTION_DIR = join(ACTUAL_UPSTREAM, '.github/actions/test-results-store');
const ACTION = join(ACTION_DIR, 'action.yml');
const TOKEN = 'token';
const HASH = '0123456789abcdef';
const ORIGIN = 'http://127.0.0.1';
const RESULT = 'the archived result';
const EXECUTABLE_MODE = 0o755;
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  cleanupTmpDirs();
});

const memoryStore = (): ResultStore => {
  const results = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    has: (hash) => Promise.resolve(results.has(hash)),
    get: (hash) => Promise.resolve(results.get(hash) ?? null),
    put: (hash, result) => {
      results.set(hash, new Uint8Array(result));
      return Promise.resolve();
    },
  };
};

const request = (
  method: string,
  path: string,
  {
    body,
    token = TOKEN,
  }: { readonly body?: string; readonly token?: string } = {},
): Request =>
  new Request(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body }),
  });

describe('test result server', () => {
  it('returns a stored result and reports a missing one', async () => {
    const handle = createHandler(memoryStore(), TOKEN);
    const path = `/v8/artifacts/${HASH}?teamId=ci`;
    expect((await handle(request('HEAD', path))).status).toBe(HTTP_NOT_FOUND);
    expect((await handle(request('GET', path))).status).toBe(HTTP_NOT_FOUND);
    expect((await handle(request('PUT', path, { body: RESULT }))).status).toBe(
      HTTP_ACCEPTED,
    );
    expect((await handle(request('HEAD', path))).status).toBe(HTTP_OK);
    expect(await (await handle(request('GET', path))).text()).toBe(RESULT);
  });

  it('answers only requests with its token', async () => {
    const handle = createHandler(memoryStore(), TOKEN);
    const response = await handle(
      request('PUT', `/v8/artifacts/${HASH}`, { body: RESULT, token: 'other' }),
    );
    expect(response.status).toBe(HTTP_UNAUTHORIZED);
  });

  it('reports a failing bucket as an error, not as a missing result', async () => {
    const failure = () => Promise.reject(new Error('bucket unavailable'));
    const handle = createHandler(
      { has: failure, get: failure, put: failure },
      TOKEN,
    );
    const response = await handle(request('GET', `/v8/artifacts/${HASH}`));
    expect(response.status).toBe(HTTP_BAD_GATEWAY);
  });
});

const NO_SUCH_KEY =
  '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>none</Message></Error>';

const refuseKey = () => new Response(null, { status: HTTP_FORBIDDEN });
const reportNoBucket = () =>
  new Response(NO_SUCH_KEY.replace('NoSuchKey', 'NoSuchBucket'), {
    status: HTTP_NOT_FOUND,
  });

const startBucket = (refuse?: () => Response) => {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const received: Array<Headers> = [];
  const server: Server<undefined> = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (incoming) => {
      received.push(incoming.headers);
      if (refuse !== undefined) {
        return refuse();
      }
      const { pathname } = new URL(incoming.url);
      if (incoming.method === 'PUT') {
        objects.set(pathname, await incoming.bytes());
        return new Response();
      }
      const object = objects.get(pathname);
      return object === undefined
        ? new Response(NO_SUCH_KEY, { status: HTTP_NOT_FOUND })
        : new Response(object);
    },
  });
  cleanups.push(() => server.stop(true));
  return { objects, received, url: `${server.url.origin}/results` };
};

const startServer = async (url: string) => {
  const fixture = mkTmp('test-results-store-');
  const pidFile = join(fixture, 'server.pid');
  // Records the detached server's process, so the test can stop it.
  write(
    fixture,
    'bin/setsid',
    `#!/usr/bin/env bash\necho "$$" > '${pidFile}'\nexec "$@"\n`,
  );
  chmodSync(join(fixture, 'bin/setsid'), EXECUTABLE_MODE);
  cleanups.push(() => {
    if (existsSync(pidFile)) {
      runProcess(
        'kill',
        fixture,
        [readFileSync(pidFile, 'utf8').trim()],
        process.env,
      );
    }
  });
  write(fixture, 'github-env', '');
  const output = join(fixture, 'output');
  const child = spawn(
    ['bash', '-c', yamlRunScript(ACTION, 'Start the server')],
    {
      cwd: fixture,
      env: Object.fromEntries([
        ...Object.entries(process.env),
        ['PATH', `${join(fixture, 'bin')}:${process.env.PATH}`],
        // As on a CodeBuild runner.
        ['AWS_REGION', 'eu-central-1'],
        ['AWS_SESSION_TOKEN', 'runner-session'],
        ['ACCESS_KEY_ID', 'id'],
        ['SECRET_ACCESS_KEY', 'secret'],
        ['PLATFORM', 'Linux-X64'],
        ['SERVER', join(ACTION_DIR, 'server.ts')],
        ['URL', url],
        ['RUNNER_TEMP', fixture],
        ['GITHUB_ENV', join(fixture, 'github-env')],
      ]),
      stdout: file(output),
      stderr: 'inherit',
    },
  );
  return {
    exitCode: await child.exited,
    output: readFileSync(output, 'utf8'),
    environment: Object.fromEntries(
      new URLSearchParams(
        readFileSync(join(fixture, 'github-env'), 'utf8')
          .trim()
          .replaceAll('\n', '&'),
      ),
    ),
  };
};

describe('test result store start', () => {
  it('gives later steps a server that keeps results in the bucket', async () => {
    const { objects, url } = startBucket();
    const { environment, exitCode } = await startServer(url);
    expect(exitCode).toBe(0);
    expect(Object.keys(environment)).toEqual([
      'TURBO_API',
      'TURBO_TOKEN',
      'TURBO_TEAM',
    ]);
    const target = `${environment.TURBO_API}/v8/artifacts/${HASH}`;
    const headers = { authorization: `Bearer ${environment.TURBO_TOKEN}` };
    expect((await fetch(target, { headers })).status).toBe(HTTP_NOT_FOUND);
    await fetch(target, { method: 'PUT', headers, body: RESULT });
    expect([...objects.keys()]).toEqual([
      `/results/v1/Linux-X64/bun-${version}/${HASH}`,
    ]);
    expect(await (await fetch(target, { headers })).text()).toBe(RESULT);
  });

  it('warns and leaves Turbo without a store when the bucket refuses the key or is missing', async () => {
    const runs = await Promise.all(
      [refuseKey, reportNoBucket].map((refuse) =>
        startServer(startBucket(refuse).url),
      ),
    );
    for (const { environment, exitCode, output } of runs) {
      expect(exitCode).toBe(0);
      expect(environment).toEqual({});
      expect(output).toContain('::warning::');
    }
  });
});

describe('test result store credentials', () => {
  it("signs for R2's region and keeps the runner's AWS session to itself", async () => {
    const { received, url } = startBucket();
    await startServer(url);
    expect(received).not.toBeEmpty();
    for (const headers of received) {
      expect(headers.get('authorization')).toContain('/auto/s3/aws4_request');
      expect(headers.get('x-amz-security-token')).toBeNull();
    }
  });
});

describe('test result store configuration', () => {
  const configured = (ageKey: string, url: string, secretFile = true) => {
    const fixture = mkTmp('test-results-store-');
    const githubOutput = join(fixture, 'github-output');
    write(fixture, 'github-output', '');
    if (secretFile) {
      write(fixture, 'secrets/test-results-ci.yaml', '');
    }
    const { status } = runProcess(
      'bash',
      fixture,
      ['-c', yamlRunScript(ACTION, 'Check for a configured store')],
      Object.fromEntries([
        ...Object.entries(process.env),
        ['AGE_KEY', ageKey],
        ['URL', url],
        ['GITHUB_OUTPUT', githubOutput],
      ]),
    );
    return { status, output: readFileSync(githubOutput, 'utf8') };
  };

  it('starts only with a key, a bucket and the secret file', () => {
    const skipped = { status: 0, output: '' };
    expect(configured('key', 'https://bucket')).toEqual({
      status: 0,
      output: 'store=true\n',
    });
    expect(configured('', 'https://bucket')).toEqual(skipped);
    expect(configured('key', '')).toEqual(skipped);
    expect(configured('key', 'https://bucket', false)).toEqual(skipped);
  });
});
