// `test -z "$(git status --porcelain)"` passes when git fails, because the
// output is then empty, and `[ "$(a)" = "$(b)" ]` passes when both commands
// fail. `if [ -n "$(git status --porcelain)" ]` skips its branch the same way,
// but `[ -n "$(a)" ] || fail` notices. An assignment instead stops a script that runs with `set -e`.

import { readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { trackedFiles } from './bun-pins';
import { isContainedPath } from './contained-path';

const SHELL_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.just',
  '.nix',
  '.yaml',
  '.yml',
]);
const SHELL_SHEBANG = /^#!.*\b(?:ba|da|k|z)?sh\b/u;
const TEST_SCRIPT = /[.-]test\.\w+$/u;
const COMMENT = /^\s*#/u;

// A command substitution with up to two levels of parentheses inside.
const OUTPUT = String.raw`"?\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)"?`;
const SPACE = String.raw`(?:\s|\\\n)+`;
const BLIND_TEST = new RegExp(
  String.raw`(?:\[|\btest)${SPACE}(?:[^\n;]*?(?:&&|\|\||-a|-o)${SPACE})?(?:!${SPACE})?(?:-z${SPACE}${OUTPUT}|-n${SPACE}${OUTPUT}(?!${SPACE}\]{1,2}${SPACE}\|\|)(?=${SPACE}\])|${OUTPUT}${SPACE}(?:==?|!=)${SPACE}(?:${OUTPUT}(?=\s)|""))`,
  'gu',
);

// The line of each test on a command's output that also passes when the
// command failed. One that handles the failure itself, with `||`, is meant.
export const blindTests = (text: string): ReadonlyArray<number> =>
  [...text.matchAll(BLIND_TEST)].flatMap(({ 0: test, index }) => {
    const start = text.lastIndexOf('\n', index) + 1;
    return test.includes('||') || COMMENT.test(text.slice(start, index + 1))
      ? []
      : [text.slice(0, index + test.length).split('\n').length];
  });

const isShellFile = (path: string, text: string): boolean =>
  SHELL_EXTENSIONS.has(extname(path)) ||
  basename(path) === 'justfile' ||
  (extname(path) === '' && SHELL_SHEBANG.test(text));

export const collectShellStatusProblems = async (
  consumer: string,
): Promise<ReadonlyArray<string>> => {
  const candidates = (trackedFiles(consumer) ?? []).filter(
    (path) =>
      (SHELL_EXTENSIONS.has(extname(path)) || extname(path) === '') &&
      !TEST_SCRIPT.test(path) &&
      isContainedPath(consumer, path, 'file'),
  );
  const problems = await Promise.all(
    candidates.map(async (path) => {
      const text = await readFile(join(consumer, path), 'utf8').catch(() => '');
      return isShellFile(path, text)
        ? blindTests(text).map(
            (line) =>
              `${path}:${line}: when the command inside this test fails, its output is empty, so the script takes the failure for an answer; store the output in a variable on its own line first, where the failure stops a script that runs with set -e`,
          )
        : [];
    }),
  );
  return problems.flat();
};
