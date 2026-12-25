---
name: ux-ui
description: Use when creating or changing a user-facing interface.
---

# UX/UI

Style with Tailwind utilities in the markup. When UI repeats, share it as a component with variants rather than an `@apply` class. Shared UI goes in `src/shared/ui` within an app and in `packages/ui` across apps.

Author theme colors in `oklch(...)`, and use Lucide (`lucide-react`) for icons in React interfaces.

David's own products use square corners (0 px radius), no all-caps labels and no gradients.

## Browser tests

Each browser-rendered app has one browser suite: Playwright tests in `browser/*.browser.ts`, run by the app's `test:browser` script with `@davidvornholt/browser-testing`. The suite runs the app's production build against a fresh, real Postgres database, so it also tests the server, its queries, its migrations, and sign-in. To set one up, follow [Set up a browser suite](references/browser-suite.md).

The suite covers the app's most important user tasks as journeys. When a change adds or alters a user task, a route, or a meaningful UI state, extend the journey that reaches it, or add one. The suite must not make the pull-request gate slower, so one journey replaces several tests that each load a page.

At each screen or state it reaches, a journey runs `expect(await scanWcag22AaViolations(page)).toEqual([])` from `@davidvornholt/browser-testing/axe`, instead of a separate accessibility test. Every call also scans at phone width and throws when the page has had an uncaught error. A test that causes one on purpose asserts it with `page.pageErrors({ filter: 'all' })` and calls `page.clearPageErrors()` before its next scan.

Tag a test whose result depends on the device, such as touch, hover, a responsive layout, or a branch on `isMobile`, with `mobileDeviceTag` from `@davidvornholt/browser-testing/playwright-config`, so it also runs on the emulated phone.

Use `page.route` only to force a state the real backend rarely produces, such as an error response or a slow reply. Sign in through the app's real sign-in flow, and fake only a third-party service, such as an OAuth provider, where the server calls it.

When the suite fails in CI, the run keeps an artifact named `browser-test-results-<attempt>` for five days, with each failed test's error context, the traces of retried tests, and the web servers' output.
