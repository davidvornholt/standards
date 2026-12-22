---
name: database
description: Use when changing database schemas, migrations, database access, or database package structure.
---

# Database and migrations

Databases default to Drizzle, and the Drizzle schema is the source of truth. Generate migrations from it with `drizzle-kit generate`, and use `drizzle-kit generate --custom` for SQL the schema can't express.

Unless a database is private to one app, its schema, migrations, Drizzle config, and scripts live in a dedicated package: `packages/db` for the primary database, and one package per additional database.

Effect code accesses PostgreSQL through `@effect/sql-pg`, using the connection helpers from the project's `@<project>/db` package rather than its own `PgClient`.

When a process opens more than one pool against the same database, such as an Effect client beside the `pg` pool an auth library uses, their maximum sizes together stay within the role's connection limit in every environment, including pull request previews. A query past a full pool waits, but one past the role's limit fails. An integration test saturates every pool at once against a role with that limit.

The canonical justfile owns the local development database (`just dev-db-start`), so don't add a project script or compose file for it. The user, password, and database name in `DATABASE_URL` apply only when its data volume is created. After changing them, confirm that the local data can be discarded, remove the container `<repo>-dev-postgres` and the volume `<repo>-dev-postgres-data`, and start it again.

`bun run` doesn't load `.env.local`, so scripts that need `DATABASE_URL` load it explicitly, as in `"db:migrate": "bun --env-file=.env.local drizzle-kit migrate"`.
