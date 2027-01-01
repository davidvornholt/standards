import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUNFIG_FILE,
  BUNFIG_LOCAL_MARKER,
  BUNFIG_SPLIT,
  inspectBunfig,
} from './bunfig';
import { splitAt } from './split-file';

const HEAD = [
  '[lint.rules]',
  '"no-console" = "error"',
  '',
  '[[lint.overrides]]',
  'files = ["scripts/**"]',
  'rules = { "no-console" = "off" }',
  '',
  '[fmt]',
  'singleQuote = true',
  '',
  '[[fmt.overrides]]',
  'files = ["*.css"]',
  'options = { singleQuote = false }',
  '',
  BUNFIG_LOCAL_MARKER,
  '',
].join('\n');

describe('the split of bunfig.toml', () => {
  it.each([
    ['nothing', ''],
    [
      'overrides',
      '[[lint.overrides]]\nfiles = ["a.ts"]\nrules = { "no-console" = "off" }\n\n[[fmt.overrides]]\nfiles = ["a.ts"]\noptions = { singleQuote = false }\n',
    ],
    ['a table of its own', '[test]\npreload = ["./setup.ts"]\n'],
  ])('accepts %s below the marker', (_label, own) => {
    expect(inspectBunfig(`${HEAD}${own}`)).toEqual([]);
  });

  it.each([
    ['[lint.rules]\n"no-console" = "off"\n', 'is not valid TOML'],
    ['options.singleQuote = true\n', 'is not valid TOML'],
    ['excludeFiles = ["a.css"]\n', 'changes the shared setting fmt.overrides'],
    [`${BUNFIG_LOCAL_MARKER}\n`, 'has more than one'],
  ])('rejects %j below the marker', (own, problem) => {
    expect(inspectBunfig(`${HEAD}${own}`)).toEqual([
      expect.stringContaining(problem),
    ]);
  });

  it('names the marker when it is missing', () => {
    expect(inspectBunfig('[fmt]\nsingleQuote = true\n')).toEqual([
      expect.stringContaining(`has no "${BUNFIG_LOCAL_MARKER}" line`),
    ]);
  });

  it('holds for the copy of this repository', () => {
    const raw = readFileSync(
      join(import.meta.dir, '../../..', BUNFIG_FILE),
      'utf8',
    );
    expect(splitAt(BUNFIG_SPLIT, raw)).not.toBeNull();
    expect(inspectBunfig(raw)).toEqual([]);
  });
});
