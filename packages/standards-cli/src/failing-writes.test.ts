// The failing-writes add-on on a real PostgreSQL, which PGlite runs inside this
// process, so standards' CI needs no server for it.

import { expect, it } from 'bun:test';
import { failingWrites } from '@davidvornholt/failing-writes';
import { PgliteClient } from '@effect/sql-pglite';
import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';

const problems = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table day (name text)`;
  yield* sql`create table note (name text)`;
  yield* sql`create table failure (name text)`;
  const writes = Effect.andThen(
    sql`insert into day values ('today')`,
    sql`insert into note values ('today')`,
  );
  const problemsOf = yield* failingWrites(['failure']);
  return yield* Effect.all({
    whole: problemsOf('whole', sql.withTransaction(writes)),
    half: problemsOf('half', writes),
    silent: problemsOf('silent', Effect.ignore(sql.withTransaction(writes))),
    recorded: problemsOf(
      'recorded',
      Effect.andThen(
        Effect.ignore(sql`insert into failure values ('today')`),
        sql.withTransaction(writes),
      ),
    ),
    broken: problemsOf('broken', Effect.fail('unplugged')),
  });
});

it('reports the actions that keep half a change or hide a lost write', async () => {
  const found = await Effect.runPromise(
    problems.pipe(Effect.provide(PgliteClient.layer({}))),
  );

  expect(found).toEqual({
    whole: [],
    half: [
      'half: reports an error when write 2 fails, but its changes to day stay. Put its writes in one sql.withTransaction.',
    ],
    silent: ['silent: reports no error when write 1 fails.'],
    recorded: [],
    broken: ['broken: fails without a failed write: unplugged'],
  });
});
