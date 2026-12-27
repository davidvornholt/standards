// The timeout of a test that starts a process, which can take longer than
// Bun's default 5 seconds on a loaded CI runner.
export const SUBPROCESS_TIMEOUT_MS = 30_000;
