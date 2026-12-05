// `npx skills add --skill review-fix` installs only the review-fix folder, so
// it carries the review skill its reviewers follow. The copy is a regular
// file, because `standards source-text` rejects a symlink in consumers.

import { describe, expect, it } from 'bun:test';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACTUAL_UPSTREAM } from './cli-test-support';

const SOURCE = '.agents/skills/review/SKILL.md';
const COPY = '.agents/skills/review-fix/review.md';

describe('review-fix copy of the review skill', () => {
  it(`is a regular file with the same bytes as ${SOURCE}; copy it over ${COPY} after editing the review skill`, () => {
    expect(lstatSync(join(ACTUAL_UPSTREAM, COPY)).isFile()).toBe(true);
    expect(readFileSync(join(ACTUAL_UPSTREAM, COPY), 'utf8')).toBe(
      readFileSync(join(ACTUAL_UPSTREAM, SOURCE), 'utf8'),
    );
  });
});
