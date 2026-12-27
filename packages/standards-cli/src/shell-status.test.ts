import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blindTests, collectShellStatusProblems } from './shell-status';

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('shell tests that cannot see a failed command', () => {
  it.each([
    'test -z "$(ss -Hltn)"',
    'if [ -z "$(git status --porcelain)" ]; then',
    '[[ -z $(git rev-list origin/main..HEAD) ]]',
    '[[ "$(sum "$a")" != "$(sum "$b")" ]]',
    '[[ $(sum < "$a") == $(sum < "$b") ]]',
    'test "$(jq -r .a "$file")" = ""',
    'if [[ -n $(git status --porcelain) ]]; then publish; fi',
    '[ -n "$(git status --porcelain)" ] && publish',
    '[[ -d "$dir" && -z "$(ls "$dir")" ]]',
    '[ "$(readlink -f "$(command -v a)")" = \\\n  "$(readlink -f b)" ]',
  ])('rejects %s', (script) => {
    expect(blindTests(`set -e\n${script}\n`)).toHaveLength(1);
  });

  it.each([
    'test -n "$(git status --porcelain)"',
    'test "$(git remote get-url origin)" = git@github.com:a/b.git',
    'test -z "$changes"',
    '[ -n "$(pidof app)" ] || fail',
    'if [ -n "$(pidof app)" ] || [ "$forced" = 1 ]; then stop; fi',
    '[[ -n "$changes" ]] && publish',
    '[[ -z "$(systemctl list-jobs || true)" ]]',
    '# `test -z "$(ss)"` passes when `ss` is missing.',
    'digest="$(sum "$a")"',
    'git diff --name-only -z "$(git merge-base HEAD main)"',
  ])('allows %s', (script) => {
    expect(blindTests(`${script}\n`)).toEqual([]);
  });

  it('reads tracked shell code and names the line, except in tests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'standards-shell-status-'));
    roots.push(root);
    execFileSync('git', ['init', '--quiet', root]);
    const blind = 'test -z "$(git status --porcelain)"\n';
    const files = {
      'deploy.sh': `set -e\n${blind}`,
      'ci.yml': `run: |\n  ${blind}`,
      update: `#!/usr/bin/env bash\n${blind}`,
      notice: blind,
      'notes.md': blind,
      'deploy.test.sh': blind,
    };
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(root, name), text);
    }
    execFileSync('git', ['add', '.'], { cwd: root });
    const problems = await collectShellStatusProblems(root);
    expect(problems.map((problem) => problem.split(': ')[0])).toEqual([
      'ci.yml:2',
      'deploy.sh:2',
      'update:2',
    ]);
  });
});
