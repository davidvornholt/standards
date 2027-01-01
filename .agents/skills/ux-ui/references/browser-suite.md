# Set up a browser suite

`apps/web` stands for the app's workspace.

## Serve the app on a fresh database

`serveOnFreshDatabase` creates a database on the server that `DATABASE_URL` names, runs the app's production server on it, and drops it afterwards. Locally that is the development database's server, and in CI the Postgres service of the Standards workflow, which sets `DATABASE_URL`.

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

- Seed the made-up data the journeys start from through the app's own repositories where they exist.
- Start the server the same way as in production.
- Choose a port that no dev server or other app's suite uses, because suites of different apps can run on one machine at once.

Write `apps/web/playwright.config.ts`:

```ts
import { createBrowserTestConfig } from '@davidvornholt/browser-testing/playwright-config';

export default createBrowserTestConfig({
  baseUrl: 'http://127.0.0.1:3150',
  webServerCommand: 'bun --env-file=.env.local browser/serve.ts',
});
```

## Wire the scripts

- In `apps/web/package.json`, add `"test:browser": "playwright test"` and the dev dependencies `@davidvornholt/browser-testing` (`workspace:*`), `@playwright/test`, and `@axe-core/playwright`, at the versions `packages/browser-testing/package.json` declares. `isolated-playwright` runs the suite without the host network, so it doesn't reach a database on the host; use it only for an app without a database.
- In the root `package.json`, add `"test:browser": "turbo run test:browser"`, and run `test:browser` in `check` and `check:fix`: `bun run standards check && turbo run lint fmt:check check-types test build test:browser --output-logs=errors-only`, with `lint:fix` instead of `lint fmt:check` in `check:fix`.
- In `turbo.json`, add the task `"test:browser": { "dependsOn": ["build", "transit"], "outputs": [], "passThroughEnv": ["DATABASE_URL"] }`.
