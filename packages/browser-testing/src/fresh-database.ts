import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import process from 'node:process';

// A browser suite's web server: the app's production build on a database of
// its own, created from DATABASE_URL and dropped when Playwright stops the
// server. DATABASE_URL names a role that may create databases on a local or
// private server: the app's development database locally, the Postgres
// service in CI. The app's own migrations and seed data fill the database,
// so the suite tests the real server, queries, and migrations.

export type ServerEnvironment = Readonly<Record<string, string>>;

export type FreshDatabaseServerOptions = {
  /** Starts the database's name, such as `rota_browser`; a random suffix keeps it unique. */
  readonly databasePrefix: string;
  /** Migrates and seeds the new database. */
  readonly prepare: (databaseUrl: string) => Promise<void>;
  /** The production server, such as `['bun', 'run', 'start']`. */
  readonly command: ReadonlyArray<string>;
  /**
   * More variables for the server, such as its port. A function gets the new
   * database's URL and may replace DATABASE_URL, such as with a restricted role.
   */
  readonly environment?:
    | ServerEnvironment
    | ((databaseUrl: string) => ServerEnvironment);
};

export type DatabaseAdmin = {
  readonly create: (name: string) => Promise<void>;
  readonly drop: (name: string) => Promise<void>;
  readonly close: () => Promise<void>;
};

const DATABASE_URL = 'DATABASE_URL';
const DATABASE_PREFIX = /^[a-z][a-z0-9_]{0,29}$/u;
// The suite creates and drops databases, so it runs only against a server on
// this machine or a private network, never a production host. An empty host
// means a Unix socket.
const PRIVATE_HOST =
  /^(?:|localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/u;

// Connection parameters that choose the server or the database. A driver
// honors them over the URL's host and path, so the checked host and the fresh
// database's name would no longer be the ones it connects to.
const TARGET_PARAMETERS = [
  'database',
  'db',
  'dbname',
  'host',
  'hostaddr',
  'hostname',
  'path',
  'port',
  'service',
];

/** Checks DATABASE_URL and gives the URL of a database `name` on the same server. */
export const freshDatabaseUrl = (adminUrl: string, name: string): string => {
  const url = new URL(adminUrl);
  const target = TARGET_PARAMETERS.filter((parameter) =>
    url.searchParams.has(parameter),
  );
  if (target.length > 0) {
    throw new Error(
      `DATABASE_URL must name its server and database in the host and path, not with ${target.join(', ')}.`,
    );
  }
  if (!PRIVATE_HOST.test(url.hostname)) {
    throw new Error(
      `DATABASE_URL must point to a local or private PostgreSQL server, not ${url.hostname}.`,
    );
  }
  url.pathname = `/${name}`;
  return url.toString();
};

export const freshDatabaseName = (prefix: string): string => {
  if (!DATABASE_PREFIX.test(prefix)) {
    throw new Error(
      `The database prefix "${prefix}" must start with a lowercase letter and hold at most 30 lowercase letters, digits, and underscores.`,
    );
  }
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
};

const stopRequested = Symbol('stop requested');

/**
 * Creates the database, prepares it, and runs the server until it exits or
 * `stop` settles, then drops the database. Resolves to the exit code.
 */
export const runOnFreshDatabase = async (
  options: FreshDatabaseServerOptions,
  host: {
    readonly adminUrl: string;
    readonly admin: DatabaseAdmin;
    readonly stop: Promise<void>;
  },
): Promise<number> => {
  const name = freshDatabaseName(options.databasePrefix);
  const databaseUrl = freshDatabaseUrl(host.adminUrl, name);
  const [program, ...args] = options.command;
  if (program === undefined) {
    throw new Error('The server command must name a program.');
  }
  const stop = host.stop.then(() => stopRequested);
  await host.admin.create(name);
  try {
    // Playwright stops the server after a grace period, so a stop during a
    // slow migration ends the run at once; dropping the database with
    // `force` ends the migration's connections.
    const preparation = options.prepare(databaseUrl);
    if ((await Promise.race([preparation, stop])) === stopRequested) {
      preparation.catch(() => undefined);
      return 0;
    }
    const { environment = {} } = options;
    const server = spawn(program, args, {
      env: {
        ...process.env,
        [DATABASE_URL]: databaseUrl,
        ...(typeof environment === 'function'
          ? environment(databaseUrl)
          : environment),
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const exited = new Promise<number>((resolve) => {
      server.once('error', (error) => {
        process.stderr.write(
          `serveOnFreshDatabase: could not start ${program}: ${error.message}\n`,
        );
        resolve(1);
      });
      // Playwright stops the whole process group, so the server can get the
      // stop signal before this process does.
      server.once('exit', (code, signal) =>
        resolve(code ?? (signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1)),
      );
    });
    const stopped = stop.then(() => {
      server.kill('SIGTERM');
      return exited;
    });
    return await Promise.race([exited, stopped]);
  } finally {
    try {
      await host.admin.drop(name);
    } finally {
      await host.admin.close();
    }
  }
};

const postgresAdmin = (adminUrl: string): DatabaseAdmin => {
  const sql = new globalThis.Bun.SQL(adminUrl, { max: 1 });
  return {
    // The name passed freshDatabaseName's pattern, so quoting it is enough.
    create: async (name) => {
      await sql.unsafe(`create database "${name}"`);
    },
    drop: async (name) => {
      await sql.unsafe(`drop database if exists "${name}" with (force)`);
    },
    close: () => sql.close(),
  };
};

/**
 * Serves the app on a fresh database and exits when the server does. Call it
 * from the script that a browser suite's Playwright `webServer` runs.
 */
export const serveOnFreshDatabase = async (
  options: FreshDatabaseServerOptions,
): Promise<never> => {
  const adminUrl = process.env[DATABASE_URL];
  if (adminUrl === undefined || adminUrl === '') {
    throw new Error(
      'DATABASE_URL must name a PostgreSQL role that may create databases, such as the development database.',
    );
  }
  const stop = new Promise<void>((resolve) => {
    process.once('SIGTERM', () => resolve());
    process.once('SIGINT', () => resolve());
  });
  const code = await runOnFreshDatabase(options, {
    adminUrl,
    admin: postgresAdmin(adminUrl),
    stop,
  });
  process.exit(code);
};
