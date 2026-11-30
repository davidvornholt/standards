// The deploy workflow's steps after the host operation: the status comment,
// the artifact pruning, and the scheduled reconcile, which asks the host for
// its previews and removes those whose pull request stopped qualifying.

import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  type GhFixtures,
  ghFixtures,
  PR_PREVIEW_DEPLOY,
  runStep,
} from './pr-preview-test-support';
import type { Json } from './standards-workflow-test-support';

afterEach(cleanupTmpDirs);

const REPOSITORY = 'owner/app';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const MARKER = '<!-- pr-preview -->';
const BOT = { login: 'github-actions[bot]' };
const COMMENTS_7 = `repos/${REPOSITORY}/issues/7/comments?per_page=100`;

const runDeployStep = (
  step: string,
  gh: GhFixtures,
  env: ReadonlyArray<readonly [string, string]>,
  tools: ReadonlyArray<readonly [string, string]> = [],
) =>
  runStep(
    {
      file: PR_PREVIEW_DEPLOY,
      step,
      cwd: mkTmp('pr-preview-step-'),
      gh,
      tools,
      env: [
        ['GH_TOKEN', 'token'],
        ['REPOSITORY', REPOSITORY],
        ['RUN_URL', 'https://github.com/owner/app/actions/runs/200'],
        ...env,
      ],
    },
    process.env,
  );

const comment = (
  env: ReadonlyArray<readonly [string, string]>,
  existing: Array<Json> = [],
) => {
  const gh = ghFixtures();
  gh.set(COMMENTS_7, existing);
  const run = runDeployStep('Update the preview comment', gh, [
    ['BUILD_RUN_URL', 'https://github.com/owner/app/actions/runs/100'],
    ['CLEANUP_OUTCOME', ''],
    ['DEPLOY_OUTCOME', ''],
    ['DESTROY_OUTCOME', ''],
    ['HEAD_SHA', HEAD],
    ['PR_NUMBER', '7'],
    ['PREVIEW_URL', 'https://7.pr.app.example.com/'],
    ['VERIFY_OUTCOME', ''],
    ...env,
  ]);
  return { ...run, calls: gh.calls(), bodies: gh.bodies() };
};
const ours = { id: 9, user: BOT, body: `${MARKER}\nPreview: old` };
// A comment that records the head the host serves.
const SERVED_LINE = `<!-- deployed: ${OLD_HEAD} -->`;
const served = { ...ours, body: `${MARKER}\n${SERVED_LINE}\nPreview: old` };
const STILL_SHOWS = `The preview at https://7.pr.app.example.com/ still shows ${OLD_HEAD}.`;
const deployed = (
  deploy: string,
  verify = '',
  cleanup = '',
): ReadonlyArray<readonly [string, string]> => [
  ['MODE', 'deploy'],
  ['REASON', 'built'],
  ['DEPLOY_OUTCOME', deploy],
  ['VERIFY_OUTCOME', verify],
  ['CLEANUP_OUTCOME', cleanup],
];

describe('pr-preview deploy comment', () => {
  it('creates the comment for a new preview', () => {
    const { result, calls, bodies } = comment(deployed('success', 'success'));

    expect(result.status).toBe(0);
    expect(calls).toEqual(['POST repos/owner/app/issues/7/comments']);
    expect(bodies).toStartWith(`body=${MARKER}\n`);
    expect(bodies).toContain('Preview: https://7.pr.app.example.com/');
  });

  it('updates its own comment and ignores a copied marker', () => {
    const { calls } = comment(deployed('success', 'success'), [
      { ...ours, id: 8, user: { login: 'someone' } },
      ours,
    ]);

    expect(calls).toEqual(['PATCH repos/owner/app/issues/comments/9']);
  });
});

describe('pr-preview deploy comment and the served head', () => {
  it('records the head of a new preview', () => {
    const { bodies } = comment(deployed('success', 'success'), [served]);

    expect(bodies).toStartWith(
      `body=${MARKER}\n<!-- deployed: ${HEAD} -->\nPreview: `,
    );
  });

  it.each<[string, ReadonlyArray<readonly [string, string]>, string]>([
    [
      'a failed build',
      [
        ['MODE', 'comment'],
        ['REASON', 'build-failed'],
      ],
      `of ${HEAD} failed. ${STILL_SHOWS}`,
    ],
    [
      'a refused change to the preview workflows',
      [
        ['MODE', 'comment'],
        ['REASON', 'preview-files'],
      ],
      `gets no new preview until the change is merged. ${STILL_SHOWS}`,
    ],
    ['a host that refused the deploy', deployed('failure'), STILL_SHOWS],
  ])('keeps the served head after %s', (_label, env, text) => {
    const { result, calls, bodies } = comment(env, [served]);

    expect(result.status).toBe(0);
    expect(calls).toEqual(['PATCH repos/owner/app/issues/comments/9']);
    expect(bodies).toStartWith(`body=${MARKER}\n${SERVED_LINE}\n`);
    expect(bodies).toContain(text);
  });

  it('creates the comment for a failed build without a preview', () => {
    const { calls, bodies } = comment([
      ['MODE', 'comment'],
      ['REASON', 'build-failed'],
    ]);

    expect(calls).toEqual(['POST repos/owner/app/issues/7/comments']);
    expect(bodies).toContain(`of ${HEAD} failed. There is no preview.`);
  });

  it('forgets the served head when the preview is removed', () => {
    const { bodies } = comment(
      [
        ['MODE', 'destroy'],
        ['REASON', 'ineligible'],
        ['DESTROY_OUTCOME', 'success'],
      ],
      [served],
    );

    expect(bodies).toBe(`body=${MARKER}\nThe preview was removed.\n`);
  });
});

describe('pr-preview deploy comment states', () => {
  it.each<[string, ReadonlyArray<readonly [string, string]>, string]>([
    [
      'a host that refused the deploy',
      deployed('failure'),
      'There is no preview.',
    ],
    [
      'a failed public check whose preview was removed',
      deployed('success', 'failure', 'success'),
      'so it was removed',
    ],
    [
      'a failed public check whose removal failed',
      deployed('success', 'failure', 'failure'),
      'removing it failed',
    ],
    [
      'a removed preview',
      [
        ['MODE', 'destroy'],
        ['REASON', 'ineligible'],
        ['DESTROY_OUTCOME', 'success'],
      ],
      'The preview was removed.',
    ],
    [
      'a failed removal',
      [
        ['MODE', 'destroy'],
        ['REASON', 'ineligible'],
        ['DESTROY_OUTCOME', 'failure'],
      ],
      'Removing the preview failed',
    ],
  ])('reports %s', (_label, env, text) => {
    const { result, calls, bodies } = comment(env, [ours]);

    expect(result.status).toBe(0);
    expect(calls).toEqual(['PATCH repos/owner/app/issues/comments/9']);
    expect(bodies).toStartWith(`body=${MARKER}\n`);
    expect(bodies).toContain(text);
  });

  it('leaves the comment alone when the deploy never reached the host', () => {
    const { result, calls } = comment(deployed('skipped'), [ours]);

    expect(result.status).toBe(0);
    expect(calls).toEqual([]);
  });

  it('posts nothing when removing a preview that never had a comment', () => {
    const { result, calls } = comment([
      ['MODE', 'destroy'],
      ['REASON', 'ineligible'],
      ['DESTROY_OUTCOME', 'success'],
    ]);

    expect(result.status).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe('pr-preview artifact pruning', () => {
  const listing = `repos/${REPOSITORY}/actions/artifacts?per_page=100`;
  const artifact = (id: number, sha: string) => ({
    id,
    name: `pr-preview-7-${sha}-1`,
    expired: false,
  });
  const prune = (gh: GhFixtures) => {
    gh.set(`repos/${REPOSITORY}/pulls/7`, {
      state: 'open',
      head: { sha: HEAD },
    });
    return runDeployStep('Delete stale preview artifacts', gh, []);
  };

  it('deletes the artifacts of old heads across pages', () => {
    const gh = ghFixtures();
    gh.set(listing, { artifacts: [artifact(1, OLD_HEAD)] });
    gh.page(listing, 2, {
      artifacts: [artifact(2, HEAD), { id: 3, name: 'other', expired: false }],
    });

    const { result } = prune(gh);

    expect(result.status).toBe(0);
    expect(gh.calls()).toEqual(['DELETE repos/owner/app/actions/artifacts/1']);
  });

  it('deletes nothing when a page of the list fails', () => {
    const gh = ghFixtures();
    gh.set(listing, { artifacts: [artifact(1, OLD_HEAD)] });
    gh.page(listing, 2, 'fail');

    const { result } = prune(gh);

    expect(result.status).not.toBe(0);
    expect(gh.calls()).toEqual([]);
  });
});

describe('pr-preview reconcile', () => {
  const pullRequest = (number: number, overrides: Json = {}) => ({
    number,
    state: 'open',
    draft: false,
    labels: [{ name: 'pr-preview' }],
    base: { ref: 'main', repo: { fullName: REPOSITORY } },
    head: { repo: { fullName: REPOSITORY } },
    ...(overrides as Record<string, unknown>),
  });
  // Answers `list` with the given output and logs every command.
  const reconcile = (gh: GhFixtures, list: string) => {
    const dir = mkTmp('pr-preview-ssh-');
    writeFileSync(join(dir, 'list'), list);
    const log = join(dir, 'ssh.log');
    const ssh = `#!/usr/bin/env bash
printf '%s\\n' "$4" >>${log}
if [ "$4" = list ]; then cat ${join(dir, 'list')}; fi
`;
    gh.set(`repos/${REPOSITORY}`, { defaultBranch: 'main' });
    const { result } = runStep(
      {
        file: PR_PREVIEW_DEPLOY,
        step: 'Remove the previews of pull requests that no longer qualify',
        cwd: mkTmp('pr-preview-step-'),
        gh,
        tools: [['ssh', ssh]],
        transform: (script) => script.replace('retry_delay=5', 'retry_delay=0'),
        env: [
          ['GH_TOKEN', 'token'],
          ['REPOSITORY', REPOSITORY],
          ['RUN_URL', 'https://github.com/owner/app/actions/runs/200'],
          ['SSH_CONFIG', '/dev/null'],
        ],
      },
      process.env,
    );
    return { result, commands: readFileSync(log, 'utf8') };
  };

  it('removes the host previews whose pull request no longer qualifies', () => {
    const gh = ghFixtures();
    gh.set(`repos/${REPOSITORY}/pulls/7`, pullRequest(7, { labels: [] }));
    gh.set(`repos/${REPOSITORY}/pulls/8`, pullRequest(8));
    gh.set(`repos/${REPOSITORY}/pulls/9`, pullRequest(9, { state: 'closed' }));
    gh.set(COMMENTS_7, [{ id: 1, user: BOT, body: `${MARKER}\nPreview: x` }]);
    gh.set(`repos/${REPOSITORY}/issues/9/comments?per_page=100`, []);

    // The last number lacks a newline, and pull request 10 doesn't exist.
    const { result, commands } = reconcile(gh, '7\n8\n9\n10');

    expect(result.status).toBe(0);
    expect(commands).toBe('list\ndestroy 7\ndestroy 9\ndestroy 10\n');
    expect(gh.calls()).toEqual(['PATCH repos/owner/app/issues/comments/1']);
    expect(gh.bodies()).toBe(`body=${MARKER}\nThe preview was removed.\n`);
  });

  it.each<[string, 'once' | 'always', number, boolean]>([
    ['retries a comment update that fails once', 'once', 0, true],
    [
      'removes the other previews before failing on a comment update',
      'always',
      1,
      false,
    ],
  ])('%s', (_label, mode, failedPatches, succeeds) => {
    const gh = ghFixtures();
    gh.set(`repos/${REPOSITORY}/pulls/7`, pullRequest(7, { labels: [] }));
    gh.set(`repos/${REPOSITORY}/pulls/9`, pullRequest(9, { labels: [] }));
    gh.set(COMMENTS_7, [{ id: 1, user: BOT, body: `${MARKER}\nPreview: x` }]);
    gh.fail(COMMENTS_7, mode);
    gh.set(`repos/${REPOSITORY}/issues/9/comments?per_page=100`, [
      { id: 2, user: BOT, body: `${MARKER}\nPreview: y` },
    ]);

    const { result, commands } = reconcile(gh, '7\n9\n');

    expect(result.status === 0).toBe(succeeds);
    expect(commands).toBe('list\ndestroy 7\ndestroy 9\n');
    expect(gh.calls()).toEqual(
      [
        'PATCH repos/owner/app/issues/comments/1',
        'PATCH repos/owner/app/issues/comments/2',
      ].slice(failedPatches),
    );
    expect(
      result.stdout.includes(
        '::warning::Updating the preview comment of pull request 7 failed',
      ),
    ).toBe(!succeeds);
  });

  it('does nothing when the host runs no previews', () => {
    const { result, commands } = reconcile(ghFixtures(), '');

    expect(result.status).toBe(0);
    expect(commands).toBe('list\n');
  });

  it('refuses a list that holds something other than pull request numbers', () => {
    const { result, commands } = reconcile(ghFixtures(), '7\n../8\n');

    expect(result.status).not.toBe(0);
    expect(commands).toBe('list\n');
  });
});
