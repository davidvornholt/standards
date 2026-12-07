import { describe, expect, it } from 'bun:test';
import {
  type DatabaseAdmin,
  freshDatabaseName,
  freshDatabaseUrl,
  runOnFreshDatabase,
} from './fresh-database';

const adminUrl = 'postgresql://app:secret@127.0.0.1:5432/app';
const uniqueName = /^rota_browser_[0-9a-f]{32}$/u;
const freshUrl =
  /^postgresql:\/\/app:secret@127\.0\.0\.1:5432\/app_browser_[0-9a-f]{32}$/u;
// Environment variable names, which aren't camelCase.
const [prepared, port, databaseUrl] = ['PREPARED', 'PORT', 'DATABASE_URL'];

const recordingAdmin = () => {
  const calls: Array<string> = [];
  const admin: DatabaseAdmin = {
    create: (name) => {
      calls.push(`create ${name}`);
      return Promise.resolve();
    },
    drop: (name) => {
      calls.push(`drop ${name}`);
      return Promise.resolve();
    },
    close: () => {
      calls.push('close');
      return Promise.resolve();
    },
  };
  return { admin, calls };
};

const never = new Promise<void>(() => undefined);

describe('freshDatabaseUrl', () => {
  it.each([
    'postgresql://app@localhost/app',
    'postgresql://app@127.0.0.1:5432/app',
    'postgresql://app@[::1]:5432/app',
    'postgresql://app@10.1.2.3/app',
    'postgresql://app@172.17.0.1/app',
    'postgresql://app@192.168.1.5/app',
  ])('accepts the local or private server %s', (url) => {
    expect(new URL(freshDatabaseUrl(url, 'rota_browser_1')).pathname).toBe(
      '/rota_browser_1',
    );
  });

  it.each([
    'postgresql://app@db.example.com/app',
    'postgresql://app@172.32.0.1/app',
    'postgresql://app@8.8.8.8/app',
  ])('rejects the public server %s', (url) => {
    expect(() => freshDatabaseUrl(url, 'rota_browser_1')).toThrow(
      'local or private PostgreSQL server',
    );
  });

  it('keeps the credentials and connection options', () => {
    expect(
      freshDatabaseUrl(`${adminUrl}?sslmode=disable`, 'rota_browser_1'),
    ).toBe(
      'postgresql://app:secret@127.0.0.1:5432/rota_browser_1?sslmode=disable',
    );
  });
});

describe('freshDatabaseName', () => {
  it('adds a unique suffix', () => {
    const first = freshDatabaseName('rota_browser');
    expect(first).toMatch(uniqueName);
    expect(freshDatabaseName('rota_browser')).not.toBe(first);
  });

  it.each(['', 'Rota', '1rota', 'rota-browser', 'rota"', 'a'.repeat(31)])(
    'rejects the prefix %p',
    (prefix) => {
      expect(() => freshDatabaseName(prefix)).toThrow('database prefix');
    },
  );
});

describe('runOnFreshDatabase', () => {
  it('serves the prepared database and drops it when the server exits', async () => {
    const { admin, calls } = recordingAdmin();
    const preparedUrls: Array<string> = [];
    const code = await runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: (url) => {
          preparedUrls.push(url);
          return Promise.resolve();
        },
        command: ['sh', '-c', 'test "$PORT" = 3150 && exit 3'],
        environment: { [port]: '3150' },
      },
      { adminUrl, admin, stop: never },
    );
    const [preparedUrl] = preparedUrls;
    expect(preparedUrl).toMatch(freshUrl);
    const name = new URL(preparedUrl ?? '').pathname.slice(1);
    expect(calls).toEqual([`create ${name}`, `drop ${name}`, 'close']);
    expect(code).toBe(3);
  });

  it('passes the server the fresh database and its exit code', async () => {
    const { admin } = recordingAdmin();
    const code = await runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: () => Promise.resolve(),
        command: [
          'sh',
          '-c',
          'case "$DATABASE_URL" in */app_browser_*) exit 3 ;; esac; exit 9',
        ],
      },
      { adminUrl, admin, stop: never },
    );
    expect(code).toBe(3);
  });

  it('lets the environment replace DATABASE_URL', async () => {
    const { admin } = recordingAdmin();
    const code = await runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: () => Promise.resolve(),
        command: ['sh', '-c', 'test "$DATABASE_URL" = "$PREPARED?role"'],
        environment: (url) => ({
          [databaseUrl]: `${url}?role`,
          [prepared]: url,
        }),
      },
      { adminUrl, admin, stop: never },
    );
    expect(code).toBe(0);
  });

  it('stops the server and drops the database when asked to stop', async () => {
    const { admin, calls } = recordingAdmin();
    const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
    const running = runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: () => Promise.resolve(),
        command: ['sleep', '30'],
      },
      { adminUrl, admin, stop: stopped },
    );
    await globalThis.Bun.sleep(100);
    expect(calls).toHaveLength(1);
    stop();
    expect(await running).toBe(0);
    expect(calls.slice(1)).toEqual([
      calls[0]?.replace('create', 'drop'),
      'close',
    ]);
  });

  it('drops the database when prepare fails, without starting the server', async () => {
    const { admin, calls } = recordingAdmin();
    const running = runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: () => Promise.reject(new Error('migration failed')),
        command: ['sh', '-c', 'exit 0'],
      },
      { adminUrl, admin, stop: never },
    );
    await expect(running).rejects.toThrow('migration failed');
    expect(calls).toHaveLength(3);
    expect(calls[1]).toStartWith('drop ');
  });

  it('refuses a public server before creating anything', async () => {
    const { admin, calls } = recordingAdmin();
    await expect(
      runOnFreshDatabase(
        {
          databasePrefix: 'app_browser',
          prepare: () => Promise.resolve(),
          command: ['true'],
        },
        { adminUrl: 'postgresql://app@db.example.com/app', admin, stop: never },
      ),
    ).rejects.toThrow('local or private PostgreSQL server');
    expect(calls).toEqual([]);
  });

  it('reports a server that cannot start', async () => {
    const { admin, calls } = recordingAdmin();
    const code = await runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: () => Promise.resolve(),
        command: ['/nonexistent/server'],
      },
      { adminUrl, admin, stop: never },
    );
    expect(code).toBe(1);
    expect(calls).toHaveLength(3);
  });
});

describe('runOnFreshDatabase safeguards', () => {
  it.each([
    'postgresql://app@127.0.0.1/app?dbname=existing',
    'postgresql://app@127.0.0.1/app?database=existing',
    'postgresql://app@127.0.0.1/app?host=db.example.com',
    'postgresql://app@127.0.0.1/app?hostaddr=8.8.8.8',
    'postgresql://app@127.0.0.1:5432/app?port=5433',
  ])(
    'refuses %s, whose parameters choose another server or database',
    async (url) => {
      const { admin, calls } = recordingAdmin();
      const preparedUrls: Array<string> = [];
      await expect(
        runOnFreshDatabase(
          {
            databasePrefix: 'app_browser',
            prepare: (fresh) => {
              preparedUrls.push(fresh);
              return Promise.resolve();
            },
            command: ['true'],
          },
          { adminUrl: url, admin, stop: never },
        ),
      ).rejects.toThrow('in the host and path');
      expect(calls).toEqual([]);
      expect(preparedUrls).toEqual([]);
    },
  );

  it('drops the database without starting the server when asked to stop during prepare', async () => {
    const { admin, calls } = recordingAdmin();
    const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
    const migration = Promise.withResolvers<void>();
    const marker = `/tmp/fresh-database-test-${crypto.randomUUID()}`;
    const running = runOnFreshDatabase(
      {
        databasePrefix: 'app_browser',
        prepare: () => migration.promise,
        command: ['touch', marker],
      },
      { adminUrl, admin, stop: stopped },
    );
    await globalThis.Bun.sleep(50);
    stop();
    expect(await running).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls.slice(1, 2)).toEqual([calls[0]?.replace('create', 'drop')]);
    migration.resolve();
    await globalThis.Bun.sleep(50);
    expect(await globalThis.Bun.file(marker).exists()).toBe(false);
  });
});
