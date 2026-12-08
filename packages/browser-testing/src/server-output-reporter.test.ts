import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FullConfig, TestCase } from '@playwright/test/reporter';
import ServerOutputReporter, {
  serverOutputFileName,
} from './server-output-reporter';

const timestamp = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;

const startedReporter = (outputDir: string): ServerOutputReporter => {
  const reporter = new ServerOutputReporter();
  reporter.onBegin({ projects: [{ outputDir }] } as unknown as FullConfig);
  return reporter;
};

describe('ServerOutputReporter', () => {
  it('writes output from outside tests to the output folder, one timed line each', () => {
    const outputDir = join(
      mkdtempSync(join(tmpdir(), 'server-output-')),
      'test-results',
    );
    try {
      const reporter = startedReporter(outputDir);
      reporter.onStdOut('\u001b[2m[WebServer] \u001b[22mready\n');
      reporter.onStdErr(Buffer.from('[WebServer] first\n[WebServer] second'));
      reporter.onStdOut('a test said this\n', {} as TestCase);

      const lines = readFileSync(
        join(outputDir, serverOutputFileName),
        'utf8',
      ).split('\n');
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatch(
        new RegExp(`^${timestamp} \\[WebServer\\] ready$`, 'u'),
      );
      expect(lines[1]).toMatch(
        new RegExp(`^${timestamp} \\[WebServer\\] first$`, 'u'),
      );
      expect(lines[2]).toMatch(
        new RegExp(`^${timestamp} \\[WebServer\\] second$`, 'u'),
      );
      expect(lines[3]).toBe('');
    } finally {
      rmSync(join(outputDir, '..'), { recursive: true, force: true });
    }
  });
});
