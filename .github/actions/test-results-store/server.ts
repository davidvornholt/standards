// Serves Turbo's remote cache API on localhost from a private S3 bucket, so
// that a pull request's CI run reuses the results that other pull requests
// stored. Turbo talks only to its own HTTP API, and only this process holds the
// bucket's key.
//
// The API: https://turborepo.dev/docs/openapi/artifacts/download-artifact

import { S3Client, serve, stderr, stdin, stdout, version, write } from 'bun';

export type ResultStore = {
  readonly has: (hash: string) => Promise<boolean>;
  // Null when the store has no such result.
  readonly get: (hash: string) => Promise<Uint8Array<ArrayBuffer> | null>;
  readonly put: (hash: string, result: Uint8Array) => Promise<void>;
};

const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_BAD_GATEWAY = 502;

// Bun's default of 10 seconds can end a large transfer.
const IDLE_TIMEOUT_SECONDS = 120;
const MAX_RESULT_BYTES = 1_073_741_824;

const ARTIFACT_PATH = /^\/v8\/artifacts\/(?<hash>[0-9a-f]+)$/u;

const respondForHash = async (
  store: ResultStore,
  hash: string,
  request: Request,
): Promise<Response> => {
  switch (request.method) {
    case 'HEAD':
      return new Response(null, {
        status: (await store.has(hash)) ? undefined : HTTP_NOT_FOUND,
      });
    case 'GET': {
      const result = await store.get(hash);
      return result === null
        ? new Response(null, { status: HTTP_NOT_FOUND })
        : new Response(result);
    }
    case 'PUT':
      await store.put(hash, await request.bytes());
      return Response.json({ urls: [] }, { status: HTTP_ACCEPTED });
    default:
      return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED });
  }
};

export const createHandler =
  (store: ResultStore, token: string) =>
  async (request: Request): Promise<Response> => {
    if (request.headers.get('authorization') !== `Bearer ${token}`) {
      return new Response(null, { status: HTTP_UNAUTHORIZED });
    }
    const { pathname } = new URL(request.url);
    if (pathname === '/v8/artifacts/status') {
      return Response.json({ status: 'enabled' });
    }
    // Turbo reports its hits and misses here. Nothing reads them.
    if (pathname === '/v8/artifacts/events') {
      return new Response();
    }
    const hash = ARTIFACT_PATH.exec(pathname)?.groups?.hash;
    if (hash === undefined) {
      return new Response(null, { status: HTTP_NOT_FOUND });
    }
    try {
      return await respondForHash(store, hash, request);
    } catch (error) {
      // Turbo warns about the failed request and runs the task itself.
      await write(stderr, `${request.method} ${hash}: ${String(error)}\n`);
      return new Response(null, { status: HTTP_BAD_GATEWAY });
    }
  };

type Settings = {
  // The bucket's S3 URL, `https://<account>.r2.cloudflarestorage.com/<bucket>`.
  readonly url: string;
  // Turbo's hashes don't include the platform, so each one has its own results.
  readonly platform: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
};

const createS3Store = (settings: Settings): ResultStore => {
  const { origin, pathname } = new URL(settings.url);
  const client = new S3Client({
    endpoint: origin,
    region: 'auto',
    bucket: pathname.slice(1),
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
  });
  // Turbo's hashes don't include the Bun version either, so a pull request that
  // raises Bun would otherwise pass without running a test on the new one.
  const file = (hash: string) =>
    client.file(`v1/${settings.platform}/bun-${version}/${hash}`);
  return {
    has: (hash) => file(hash).exists(),
    get: async (hash) => {
      try {
        return await file(hash).bytes();
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'NoSuchKey'
        ) {
          return null;
        }
        throw error;
      }
    },
    put: async (hash, result) => {
      await file(hash).write(result);
    },
  };
};

if (import.meta.main) {
  // The key arrives on standard input, because other processes of the job can
  // read this one's arguments and environment.
  const settings = (await stdin.json()) as Settings;
  const store = createS3Store(settings);
  // Fails the start when the key or the bucket is wrong. Only the answer to a
  // GET tells a missing bucket from a missing result.
  await store.get('0');
  const token = crypto.randomUUID();
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    maxRequestBodySize: MAX_RESULT_BYTES,
    fetch: createHandler(store, token),
  });
  await write(
    stdout,
    [
      `TURBO_API=http://127.0.0.1:${server.port}`,
      `TURBO_TOKEN=${token}`,
      'TURBO_TEAM=ci',
      '',
    ].join('\n'),
  );
}
