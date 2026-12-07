# Set up a browser suite

`apps/web` stands for the app's workspace. The steps need `@davidvornholt/standards` 0.50.0 or later in the root `package.json`, because older CLIs reject a gate that runs `test:browser`. The weekly standards sync raises the pin; otherwise raise it and run `bun install`.

## Serve the app on a fresh database

`serveOnFreshDatabase` from `@davidvornholt/browser-testing/fresh-database` creates a database with a unique name on the server that `DATABASE_URL` names, lets the app migrate and seed it, starts the production server on it, and drops it when Playwright stops the server. `DATABASE_URL` must name a role that may create databases on a local or private server: locally the app's development database, in CI the Postgres service of the Standards workflow, which sets `DATABASE_URL` for the gate.

Write `apps/web/browser/serve.ts`:

```ts
import { serveOnFreshDatabase } from '@davidvornholt/browser-testing/fresh-database';
import { migrateDatabase } from '@app/db/migrate';
import { seedBrowserData } from './seed';

await serveOnFreshDatabase({
  databasePrefix: 'app_browser',
  prepare: async (databaseUrl) => {
    await migrateDatabase(databaseUrl);
    await seedBrowserData(databaseUrl);
  },
  command: ['bun', 'run', 'start'],
  environment: { PORT: '3150', HOST: '127.0.0.1' },
});
```

- `prepare` runs the app's own migrations and writes the made-up data the journeys start from, through the app's own repositories where they exist.
- `command` starts the production build, the same way the app starts in production. The server gets `DATABASE_URL` set to the fresh database, plus the variables in `environment`. Pass a function of the database's URL to `environment` to replace `DATABASE_URL`, such as with a restricted role.
- Choose a port that no dev server or other app's suite uses, because suites of different apps can run on one machine at once.

Write `apps/web/playwright.config.ts`:

```ts
import { createBrowserTestConfig } from '@davidvornholt/browser-testing/playwright-config';

export default createBrowserTestConfig({
  baseUrl: 'http://127.0.0.1:3150',
  webServerCommand: 'bun --env-file=.env.local browser/serve.ts',
});
```

The configuration runs `browser/*.browser.ts`, starts the web server, and stops it with SIGTERM so `serve.ts` can drop its database. `--env-file=.env.local` gives a local run the development `DATABASE_URL`, and in CI, where the file doesn't exist, the workflow's variable applies.

## Wire the scripts

- In `apps/web/package.json`, add `"test:browser": "playwright test"` and the dev dependencies `@davidvornholt/browser-testing` (`workspace:*`), `@playwright/test`, and `@axe-core/playwright`, at the versions `packages/browser-testing/package.json` declares. `isolated-playwright` runs the suite without the host network, so it doesn't reach a database on the host; use it only for an app without a database.
- In the root `package.json`, add `"test:browser": "turbo run test:browser"`, and run `test:browser` in `check` and `check:fix`: `standards check && turbo run lint check-types test build test:browser --output-logs=errors-only`, with `lint:fix` in `check:fix`.
- In `turbo.json`, add the task `"test:browser": { "dependsOn": ["build"], "cache": false, "passThroughEnv": ["DATABASE_URL"] }`.

## Move an old accessibility suite

An app whose suite is still in `a11y/*.a11y.ts`, run by `test:a11y` with `@davidvornholt/a11y-testing`, moves in one pull request, because one workspace can't hold both kinds of suite:

1. Set up the fresh database, configuration, and scripts above, in place of the old fixture pages, fixture servers, faked backends, and `test:a11y` wiring. If the workspace's `tsconfig.json` lists `a11y` in `include`, list `browser` instead, so the journeys and `serve.ts` stay type-checked.
2. Turn the old per-state tests into journeys in `browser/*.browser.ts`, each with a scan at every screen or state it reaches. Keep a test of a state the real backend rarely produces, forced with `page.route`, and an isolated test of a complex widget, named for what it tests.
3. Delete `a11y/`, the workspace's `test:a11y` script, and its dependency on `@davidvornholt/a11y-testing`.
4. Compare the duration of the pull request's Standards run with recent runs on main, and say in the pull request how the suite's coverage and duration changed.

While other workspaces in the repository still have `*.a11y.ts` files, keep the root `test:a11y` script and Turbo task, and run both suites in `check` and `check:fix`: `standards check && turbo run lint check-types test build test:browser test:a11y --output-logs=errors-only`. The last workspace to move removes them.
