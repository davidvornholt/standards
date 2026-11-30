// Structural contracts of the pr-preview add-on's workflows: the build runs
// pull request code without any secret or write access, and the deploy runs
// only default-branch code with the environment that holds the deploy key.

import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parse as parseYaml } from 'yaml';
import {
  ACTUAL_UPSTREAM,
  cleanupTmpDirs,
  mkTmp,
  yamlRunScript,
} from './cli-test-support';
import {
  ghFixtures,
  PR_PREVIEW_BUILD,
  PR_PREVIEW_DEPLOY,
  runStep,
} from './pr-preview-test-support';
import type { Json } from './standards-workflow-test-support';

afterEach(cleanupTmpDirs);

const REGISTRY_WRITE = /push: true|type=registry[^\n]*mode=max/u;
const FORCED_COMMAND = /pr-preview \\?\n?\s*"(?<command>[^"]+)"/gu;
const MKTEMP_TEMPLATE = /mktemp (?:-d )?"\$RUNNER_TEMP\/(?<template>[^"]+)"/gu;
const CHECKED_FILE = /^\s+(?<path>\.github\/\S+?)(?: \\|; do)$/gmu;
const expression = (body: string): string => `\${{ ${body} }}`;

type Step = {
  readonly name?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
};
type Job = {
  readonly if?: string;
  readonly permissions?: unknown;
  readonly environment?: unknown;
  readonly concurrency?: unknown;
  readonly steps: ReadonlyArray<Step>;
};
type Workflow = {
  readonly name: string;
  readonly on: Record<string, unknown>;
  readonly permissions: unknown;
  readonly jobs: Record<string, Job>;
};

const readWorkflow = (path: string): Workflow =>
  parseYaml(readFileSync(path, 'utf8')) as Workflow;
const build = readWorkflow(PR_PREVIEW_BUILD);
const deploy = readWorkflow(PR_PREVIEW_DEPLOY);
const buildText = readFileSync(PR_PREVIEW_BUILD, 'utf8');
const deployText = readFileSync(PR_PREVIEW_DEPLOY, 'utf8');
const job = (workflow: Workflow, name: string): Job => {
  const found = workflow.jobs[name];
  if (found === undefined) {
    throw new Error(`missing job ${name}`);
  }
  return found;
};

describe('pr-preview build workflow', () => {
  it('runs pull request code with no secret and read-only access', () => {
    expect(Object.keys(build.on)).toEqual(['pull_request']);
    expect(build.permissions).toEqual({});
    expect(job(build, 'build').permissions).toEqual({
      contents: 'read',
      packages: 'read',
    });
    expect(job(build, 'teardown').permissions).toBeUndefined();
    expect(buildText).not.toContain('secrets.');
    expect(buildText).not.toMatch(REGISTRY_WRITE);
  });

  it('builds only same-repository pull requests labeled for a preview against the default branch', () => {
    const condition = job(build, 'build').if ?? '';
    for (const clause of [
      'github.event.pull_request.head.repo.full_name == github.repository',
      'github.event.pull_request.base.ref == github.event.repository.default_branch',
      "contains(github.event.pull_request.labels.*.name, 'pr-preview')",
      '!github.event.pull_request.draft',
    ]) {
      expect(condition).toContain(clause);
    }
  });

  it('keeps the teardown job free of pull request code', () => {
    const { steps } = job(build, 'teardown');
    expect(steps).toHaveLength(1);
    expect(steps[0]?.uses).toBeUndefined();
  });

  it('uploads the archive and metadata the deploy expects', () => {
    const upload = job(build, 'build').steps.find(
      (step) => step.uses === 'actions/upload-artifact@v7',
    );
    expect(upload?.with?.name).toBe(
      [
        'pr-preview',
        expression('github.event.pull_request.number'),
        expression('github.event.pull_request.head.sha'),
        expression('github.run_attempt'),
      ].join('-'),
    );
    expect(upload?.with?.['retention-days']).toBe(1);
    expect(upload?.with?.['compression-level']).toBe(0);
  });
});

describe('pr-preview deploy workflow', () => {
  it('runs after the build workflow from the default branch only', () => {
    expect(deploy.on).toEqual(
      Object.fromEntries([
        ['workflow_run', { workflows: [build.name], types: ['completed'] }],
      ]),
    );
    expect(deploy.permissions).toEqual({});
    const preview = job(deploy, 'preview');
    expect(preview.permissions).toEqual({
      actions: 'write',
      contents: 'read',
      'pull-requests': 'write',
    });
    expect(preview.environment).toEqual({
      name: 'pr-preview',
      url: expression('steps.deploy.outputs.url'),
    });
    const checkout = preview.steps.find(
      (step) => step.uses === 'actions/checkout@v7',
    );
    expect(checkout?.with).toEqual({ 'persist-credentials': false });
    expect(deployText).not.toContain('actions/download-artifact');
    expect(deployText).not.toContain('ghcr.io');
  });

  it('runs host operations one at a time in request order', () => {
    expect(job(deploy, 'preview').concurrency).toEqual({
      group: expression(
        "vars.PR_PREVIEW_CONCURRENCY_GROUP || format('pr-preview-{0}', github.repository)",
      ),
      'cancel-in-progress': false,
      queue: 'max',
    });
  });

  it('calls exactly the forced command contract', () => {
    const commands = [...deployText.matchAll(FORCED_COMMAND)]
      .map((match) => match.groups?.command ?? '')
      .toSorted((left, right) => left.localeCompare(right));
    expect(commands).toEqual([
      'deploy $PR_NUMBER $APP_IMAGE $MIGRATION_IMAGE $HEAD_SHA',
      'destroy $PR_NUMBER',
      'destroy $PR_NUMBER',
    ]);
  });

  it('gives each temporary file a distinct template that the cleanup removes', () => {
    const templates = [...deployText.matchAll(MKTEMP_TEMPLATE)].map(
      (match) => match.groups?.template ?? '',
    );
    expect(templates.length).toBeGreaterThan(0);
    expect(new Set(templates).size).toBe(templates.length);
    for (const template of templates) {
      expect(template.startsWith('pr-preview-')).toBe(true);
    }
    expect(deployText).toContain('rm -rf -- "$RUNNER_TEMP"/pr-preview-*');
  });

  it('refuses pull requests that change any of the add-on files', () => {
    const manifest = JSON.parse(
      readFileSync(join(ACTUAL_UPSTREAM, 'sync-standards.json'), 'utf8'),
    ) as {
      readonly addons: Record<string, { readonly paths: Array<string> }>;
    };
    const script = yamlRunScript(
      PR_PREVIEW_DEPLOY,
      'Select the preview operation',
    );
    const checked = [...script.matchAll(CHECKED_FILE)].map(
      (match) => match.groups?.path,
    );
    expect(checked).toEqual(
      (manifest.addons['pr-preview']?.paths ?? []).map((path) =>
        path.endsWith('.yml') ? path : `${path}/action.yml`,
      ),
    );
  });
});

describe('pr-preview deploy comment', () => {
  const comment = (
    env: ReadonlyArray<readonly [string, string]>,
    existing: Array<Json> = [],
  ) => {
    const gh = ghFixtures();
    gh.set('repos/owner/app/issues/7/comments?per_page=100', existing);
    const run = runStep(
      {
        file: PR_PREVIEW_DEPLOY,
        step: 'Update the preview comment',
        cwd: mkTmp('pr-preview-comment-'),
        gh,
        env: [
          ['BUILD_RUN_URL', 'https://github.com/owner/app/actions/runs/100'],
          ['CLEANUP_OUTCOME', ''],
          ['DEPLOY_OUTCOME', ''],
          ['DESTROY_OUTCOME', ''],
          ['GH_TOKEN', 'token'],
          ['HEAD_SHA', 'a'.repeat(40)],
          ['PR_NUMBER', '7'],
          ['REPOSITORY', 'owner/app'],
          ['RUN_URL', 'https://github.com/owner/app/actions/runs/200'],
          ['URL', 'https://7.pr.app.example.com/'],
          ...env,
        ],
      },
      process.env,
    );
    return { ...run, calls: gh.calls(), bodies: gh.bodies() };
  };
  const ours = {
    id: 9,
    user: { login: 'github-actions[bot]' },
    body: '<!-- pr-preview -->\nPreview: old',
  };

  it('creates the comment for a new preview', () => {
    const { result, calls, bodies } = comment([
      ['MODE', 'deploy'],
      ['REASON', 'built'],
      ['DEPLOY_OUTCOME', 'success'],
    ]);

    expect(result.status).toBe(0);
    expect(calls).toEqual(['POST repos/owner/app/issues/7/comments']);
    expect(bodies).toContain('Preview: https://7.pr.app.example.com/');
  });

  it('updates its own comment and ignores a copied marker', () => {
    const { calls } = comment(
      [
        ['MODE', 'deploy'],
        ['REASON', 'built'],
        ['DEPLOY_OUTCOME', 'success'],
      ],
      [{ ...ours, id: 8, user: { login: 'someone' } }, ours],
    );

    expect(calls).toEqual(['PATCH repos/owner/app/issues/comments/9']);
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

  it('reports a failed removal in the existing comment', () => {
    const { calls, bodies } = comment(
      [
        ['MODE', 'destroy'],
        ['REASON', 'ineligible'],
        ['DESTROY_OUTCOME', 'failure'],
      ],
      [ours],
    );

    expect(calls).toEqual(['PATCH repos/owner/app/issues/comments/9']);
    expect(bodies).toContain('Removing the preview failed');
  });
});
