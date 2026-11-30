// The deploy workflow's steps after the host operation: the status comment,
// whose live marker records that a preview may exist, the artifact pruning,
// and the scheduled reconcile that removes previews no build run reported.

import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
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
const LIVE = '<!-- pr-preview -->\n<!-- pr-preview: live -->';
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
    ['URL', 'https://7.pr.app.example.com/'],
    ['VERIFY_OUTCOME', ''],
    ...env,
  ]);
  return { ...run, calls: gh.calls(), bodies: gh.bodies() };
};
const ours = { id: 9, user: BOT, body: `${LIVE}\nPreview: old` };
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
  it('creates a live comment for a new preview', () => {
    const { result, calls, bodies } = comment(deployed('success', 'success'));

    expect(result.status).toBe(0);
    expect(calls).toEqual(['POST repos/owner/app/issues/7/comments']);
    expect(bodies).toStartWith(`body=${LIVE}\n`);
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

describe('pr-preview deploy comment states', () => {
  it.each<[string, ReadonlyArray<readonly [string, string]>, boolean, string]>([
    [
      'a host that refused the deploy',
      deployed('failure'),
      true,
      'any earlier preview stays as it was',
    ],
    [
      'a failed public check whose preview was removed',
      deployed('success', 'failure', 'success'),
      false,
      'so it was removed',
    ],
    [
      'a failed public check whose removal failed',
      deployed('success', 'failure', 'failure'),
      true,
      'removing it failed',
    ],
    [
      'a removed preview',
      [
        ['MODE', 'destroy'],
        ['REASON', 'ineligible'],
        ['DESTROY_OUTCOME', 'success'],
      ],
      false,
      'The preview was removed.',
    ],
    [
      'a failed removal',
      [
        ['MODE', 'destroy'],
        ['REASON', 'ineligible'],
        ['DESTROY_OUTCOME', 'failure'],
      ],
      true,
      'Removing the preview failed',
    ],
  ])('reports %s', (_label, env, live, text) => {
    const { result, calls, bodies } = comment(env, [ours]);

    expect(result.status).toBe(0);
    expect(calls).toEqual(['PATCH repos/owner/app/issues/comments/9']);
    expect(bodies.startsWith(`body=${LIVE}\n`)).toBe(live);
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
  const now = new Date().toISOString();
  const pullRequest = (number: number, overrides: Json = {}) => ({
    number,
    state: 'open',
    draft: false,
    updatedAt: now,
    labels: [{ name: 'pr-preview' }],
    base: { ref: 'main', repo: { fullName: REPOSITORY } },
    head: { repo: { fullName: REPOSITORY } },
    ...(overrides as Record<string, unknown>),
  });

  it('plans the previews whose pull request stopped qualifying without a build run', () => {
    const gh = ghFixtures();
    gh.set(`repos/${REPOSITORY}`, { defaultBranch: 'main' });
    gh.set(
      `repos/${REPOSITORY}/pulls?state=all&sort=updated&direction=desc&per_page=100`,
      [
        pullRequest(7, { labels: [] }),
        pullRequest(8),
        pullRequest(9, { state: 'closed' }),
        pullRequest(10, { labels: [], updatedAt: '2020-01-01T00:00:00Z' }),
      ],
    );
    gh.set(COMMENTS_7, [{ id: 1, user: BOT, body: `${LIVE}\nPreview: x` }]);
    gh.set(`repos/${REPOSITORY}/issues/9/comments?per_page=100`, [
      {
        id: 2,
        user: BOT,
        body: '<!-- pr-preview -->\nThe preview was removed.',
      },
    ]);

    const { result, outputs } = runDeployStep(
      'Find previews of pull requests that stopped qualifying',
      gh,
      [],
    );

    expect(result.status).toBe(0);
    expect(outputs['pull-requests']).toBe('[7]');
  });

  it('removes a planned preview unless its pull request qualifies again', () => {
    const gh = ghFixtures();
    gh.set(`repos/${REPOSITORY}`, { defaultBranch: 'main' });
    gh.set(`repos/${REPOSITORY}/pulls/7`, pullRequest(7, { labels: [] }));
    gh.set(`repos/${REPOSITORY}/pulls/8`, pullRequest(8));
    gh.set(COMMENTS_7, [{ id: 1, user: BOT, body: `${LIVE}\nPreview: x` }]);
    const log = `${mkTmp('pr-preview-ssh-')}/ssh.log`;

    const { result } = runDeployStep(
      'Remove the previews',
      gh,
      [
        ['PULL_REQUESTS', '[7, 8]'],
        ['SSH_CONFIG', '/dev/null'],
      ],
      [['ssh', `#!/usr/bin/env bash\nprintf '%s\\n' "$4" >>${log}\n`]],
    );

    expect(result.status).toBe(0);
    expect(gh.calls()).toEqual(['PATCH repos/owner/app/issues/comments/1']);
    expect(gh.bodies()).toBe(
      'body=<!-- pr-preview -->\nThe preview was removed.\n',
    );
    expect(readFileSync(log, 'utf8')).toBe('destroy 7\n');
  });
});
