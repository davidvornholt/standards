// The deploy workflow checks the pull request again right before it streams
// the archive to the host, because the pull request can close, lose its
// label, or get a new head while the artifact downloads and validates. It
// checks a teardown again too, because the label can come back meanwhile.

import { afterEach, describe, expect, it } from 'bun:test';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  type GhFixtures,
  ghFixtures,
  PR_PREVIEW_DEPLOY,
  runStep,
} from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const REPOSITORY = 'owner/app';
const HEAD = 'a'.repeat(40);
const PULL_REQUEST = `repos/${REPOSITORY}/pulls/7`;

const qualifying = {
  number: 7,
  state: 'open',
  draft: false,
  labels: [{ name: 'pr-preview' }],
  base: { ref: 'main', repo: { fullName: REPOSITORY } },
  head: { ref: 'feature', sha: HEAD, repo: { fullName: REPOSITORY } },
};

const recheck = (gh: GhFixtures, mode = 'deploy') =>
  runStep(
    {
      file: PR_PREVIEW_DEPLOY,
      step: 'Recheck the pull request',
      cwd: mkTmp('pr-preview-recheck-'),
      gh,
      env: [
        ['DEFAULT_BRANCH', 'main'],
        ['GH_TOKEN', 'token'],
        ['HEAD_SHA', HEAD],
        ['MODE', mode],
        ['PR_NUMBER', '7'],
        ['REPOSITORY', REPOSITORY],
      ],
    },
    process.env,
  );

describe('pr-preview deploy recheck', () => {
  it('lets the deploy run while the pull request still qualifies at the same head', () => {
    const gh = ghFixtures();
    gh.set(PULL_REQUEST, qualifying);

    const { result, outputs } = recheck(gh);

    expect(result.status).toBe(0);
    expect(outputs).toEqual({ qualifies: 'true', current: 'true' });
  });

  // The selection saw the pull request qualify, and it changed before the
  // deploy step.
  it.each<[string, Record<string, unknown>]>([
    ['loses its label', { labels: [] }],
    ['closes', { state: 'closed' }],
    ['becomes a draft', { draft: true }],
    [
      'moves off the default branch',
      { base: { ref: 'other', repo: { fullName: REPOSITORY } } },
    ],
    [
      'gets a new head',
      {
        head: {
          ref: 'feature',
          sha: 'b'.repeat(40),
          repo: { fullName: REPOSITORY },
        },
      },
    ],
  ])('deploys nothing when the pull request %s', (_label, change) => {
    const gh = ghFixtures();
    gh.set(PULL_REQUEST, { ...qualifying, ...change });

    const { result, outputs } = recheck(gh);

    expect(result.status).toBe(0);
    expect(outputs.current).toBeUndefined();
    expect(result.stdout).toContain(
      `::notice::Pull request 7 no longer qualifies for a preview of ${HEAD}`,
    );
  });

  // The teardown saw the label removed, and it was restored before SSH.
  it('keeps the preview when a pull request qualifies again before its teardown', () => {
    const gh = ghFixtures();
    gh.set(PULL_REQUEST, qualifying);

    const { result, outputs } = recheck(gh, 'destroy');

    expect(result.status).toBe(0);
    expect(outputs).toEqual({ qualifies: 'true' });
    expect(result.stdout).toContain(
      '::notice::Pull request 7 qualifies for a preview again, so it keeps its preview',
    );
  });

  it('lets a teardown run while the pull request still lacks its label', () => {
    const gh = ghFixtures();
    gh.set(PULL_REQUEST, { ...qualifying, labels: [] });

    const { result, outputs } = recheck(gh, 'destroy');

    expect(result.status).toBe(0);
    expect(outputs).toEqual({});
  });

  it('fails without deploying when reading the pull request fails', () => {
    const gh = ghFixtures();
    gh.set(PULL_REQUEST, qualifying);
    gh.fail(PULL_REQUEST, 'always');

    const { result, outputs } = recheck(gh);

    expect(result.status).not.toBe(0);
    expect(outputs).toEqual({});
  });
});
