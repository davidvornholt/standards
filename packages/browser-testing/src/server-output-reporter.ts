import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { FullConfig, Reporter, TestCase } from '@playwright/test/reporter';

export const serverOutputFileName = 'server-output.log';

// Writes what the web servers print, and anything else printed outside a
// test, to `server-output.log` in the suite's output folder, where CI keeps it
// with the traces when the suite fails. Each line starts with the time it
// arrived, to line it up with a trace's timeline. Playwright holds back output
// until the run begins, so the server's start-up lines carry that time.
// A test's own output is already in its trace.
export default class ServerOutputReporter implements Reporter {
  private file: string | undefined;

  onBegin(config: FullConfig): void {
    const outputDir = config.projects[0]?.outputDir;
    if (outputDir !== undefined) {
      mkdirSync(outputDir, { recursive: true });
      this.file = join(outputDir, serverOutputFileName);
    }
  }

  onStdOut(chunk: string | Buffer, test?: TestCase): void {
    this.write(chunk, test);
  }

  onStdErr(chunk: string | Buffer, test?: TestCase): void {
    this.write(chunk, test);
  }

  private write(chunk: string | Buffer, test: TestCase | undefined): void {
    if (this.file === undefined || test !== undefined) {
      return;
    }
    const time = new Date().toISOString();
    const lines = stripVTControlCharacters(chunk.toString()).split('\n');
    if (lines.at(-1) === '') {
      lines.pop();
    }
    appendFileSync(
      this.file,
      lines.map((line) => `${time} ${line}\n`).join(''),
    );
  }
}
