---
name: ux-ui
description: Use when creating or changing a user-facing interface.
---

# UX/UI

Style with Tailwind utilities in the markup. When UI repeats, share it as a component with variants rather than an `@apply` class. Custom CSS is fine where utilities would obscure the intent.

Shared UI goes in `src/shared/ui` within an app and in `packages/ui` across apps.

Components use the app theme's semantic tokens rather than raw palette values. Author theme colors in `oklch(...)`.

Use Lucide (`lucide-react`) for icons in React interfaces.

## Browser tests

Each browser-rendered app has one browser suite: Playwright tests in `browser/*.browser.ts`, run by the app's `test:browser` script with `@davidvornholt/browser-testing`. The suite runs the app's production build against a fresh, real Postgres database, so it also tests the server, its queries, its migrations, and sign-in. It covers the app's most important user tasks as journeys. When a change adds or alters a user task, a route, or a meaningful UI state, extend the journey that reaches it, or add one.

A journey checks accessibility as it goes: at each screen or state it reaches, it runs `expect(await scanWcag22AaViolations(page)).toEqual([])`, with the scanner from `@davidvornholt/browser-testing/axe`, instead of a separate test per state. The scanner returns the violations rather than failing the test, so a call without the assertion checks no accessibility. It does throw when the page has thrown an uncaught error since it opened, even before a navigation, because a page that breaks while it hydrates still renders and passes its scans. A test that makes the page throw on purpose asserts the errors with `page.pageErrors({ filter: 'all' })` and clears them with `page.clearPageErrors()` before its next scan. Every call also scans at phone width, so a scan needs no phone run. While an element is in fullscreen, such as a presented slide deck, the call scans only at the current size, because the fullscreen element fills the screen whatever the window's width. Tag a test whose result depends on the device or screen size, such as touch, hover, a responsive layout, or a branch on `isMobile`, with `mobileDeviceTag` from `@davidvornholt/browser-testing/playwright-config`, so it also runs on the emulated phone.

Use `page.route` only to force a state the real backend rarely produces, such as an error response or a slow reply, never in place of the app's own backend. Sign in through the app's real sign-in flow, and fake only a third-party service, such as an OAuth provider, where the server calls it. A complex widget may have an isolated browser test, named for what it tests rather than as an accessibility test.

The suite must not make the pull-request gate slower: one journey replaces several tests that each load a page, so merging tests into journeys should make it faster.

When the suite fails in CI, the run keeps an artifact named `browser-test-results-<attempt>` for five days. It holds each failed test's error context, the trace of each retried test, and `test-results/server-output.log`, the web servers' output with the time of each line. Fetch it with `gh run download <run-id> --name browser-test-results-1`, and open a trace with `bunx playwright show-trace <trace.zip>` in the app's folder.

To set up a suite, follow [Set up a browser suite](references/browser-suite.md).
