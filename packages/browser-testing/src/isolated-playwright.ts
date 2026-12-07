#!/usr/bin/env bun
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import process from 'node:process';
import { networkIsolatedCommand } from './network-isolation';

// Runs `playwright test` with this command's arguments in a private
// loopback-only network namespace where the host supports one, and on the
// host network otherwise. The installed Playwright comes from PATH, as in a
// `playwright test` package script.
//
// Inside the namespace the web server and the tests cannot reach the host
// network: no database or service on the host, no internet, and no package
// registry, so `bunx` must find an installed package. An app whose web
// server needs the host network, such as for a database on the host, runs
// `playwright test` instead. Chromium runs there only without its sandbox, so do not set
// `chromiumSandbox: true`. Hosts that restrict unprivileged user namespaces,
// such as GitHub's `ubuntu-24.04` runners, use the host network.

const forwardedSignals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
const signalExitBase = 128;
const { command, notice } = networkIsolatedCommand([
  'playwright',
  'test',
  ...process.argv.slice(2),
]);
const [program = 'playwright', ...args] = command;

if (notice !== null) {
  process.stderr.write(`isolated-playwright: ${notice}\n`);
}

const forward = (signal: NodeJS.Signals) => {
  tests.kill(signal);
};
// Catch the signals before Playwright starts: one that arrived between its
// start and the handlers would end this process at once and leave Playwright
// running. Handlers run only after this synchronous setup, once `tests` exists.
for (const signal of forwardedSignals) {
  process.on(signal, forward);
}
const tests = spawn(program, args, { stdio: 'inherit' });

tests.on('error', (error) => {
  process.stderr.write(
    `isolated-playwright: could not start ${program}: ${error.message}\n`,
  );
  process.exit(1);
});

tests.on('exit', (code, signal) => {
  for (const forwarded of forwardedSignals) {
    process.off(forwarded, forward);
  }
  if (signal === null) {
    process.exit(code ?? 1);
  }
  // End the same way Playwright ended, so callers see the signal. The exit
  // code is the shell's convention in case the signal does not end this
  // process.
  process.exitCode = signalExitBase + constants.signals[signal];
  process.kill(process.pid, signal);
});
