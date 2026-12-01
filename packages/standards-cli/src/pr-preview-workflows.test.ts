// Structural contracts of the pr-preview add-on's workflows: the build runs
// pull request code without any secret or write access, and the deploy runs
// only default-branch code with the environment that holds the deploy key.

import { afterEach, describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  ACTUAL_UPSTREAM,
  cleanupTmpDirs,
  yamlRunScript,
} from './cli-test-support';
import {
  PR_PREVIEW_BUILD,
  PR_PREVIEW_DEPLOY,
  PR_PREVIEW_SSH_ACTION,
} from './pr-preview-test-support';
import { evaluateCondition } from './workflow-condition-test-support';

afterEach(cleanupTmpDirs);

const REGISTRY_WRITE = /push: true|type=registry[^\n]*mode=max/u;
const FORCED_COMMAND = /pr-preview \\?\n?\s*"(?<command>[^"]+)"/gu;
const MKTEMP_TEMPLATE = /mktemp (?:-d )?"\$RUNNER_TEMP\/(?<template>[^"]+)"/gu;
const CHECKED_FILE = /^\s+(?<path>\.github\/\S+?)(?: \\|; do)$/gmu;
const expression = (body: string): string => `\${{ ${body} }}`;
type Step = {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly 'continue-on-error'?: boolean;
  readonly uses?: string;
  readonly env?: Record<string, unknown>;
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
const sshText = readFileSync(PR_PREVIEW_SSH_ACTION, 'utf8');
const job = (workflow: Workflow, name: string): Job => {
  const found = workflow.jobs[name];
  if (found === undefined) {
    throw new Error(`missing job ${name}`);
  }
  return found;
};
const stepWithId = (found: Job, id: string): Step => {
  const match = found.steps.find((candidate) => candidate.id === id);
  if (match === undefined) {
    throw new Error(`missing step ${id}`);
  }
  return match;
};
const QUEUE = {
  group: `pr-preview-${expression('github.repository')}`,
  'cancel-in-progress': false,
  queue: 'max',
};

// Runs the build job's steps the way GitHub does: a step runs while no
// earlier step has failed the job and its condition holds, and a step that
// may fail doesn't fail the job. Every step but the registry login succeeds.
const buildStepsRun = (login: string): ReadonlyArray<string> => {
  const context = Object.fromEntries([
    ['steps.config.outputs.migration', 'true'],
    ['steps.config.outputs.prepare-script', 'scripts/prepare.sh'],
    ['steps.config.outputs.smoke-postgres', 'true'],
    ['steps.cache-login.outcome', login],
  ]);
  let jobFailed = false;
  const ran: Array<string> = [];
  for (const step of job(build, 'build').steps) {
    if (
      !jobFailed &&
      (step.if === undefined || evaluateCondition(step.if, context))
    ) {
      ran.push(step.name ?? '');
      const failed = step.id === 'cache-login' && login === 'failure';
      jobFailed = failed && step['continue-on-error'] !== true;
    }
  }
  return ran;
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

  it('writes neither Actions caches nor build records', () => {
    const { steps } = job(build, 'build');
    const buildx = steps.find(
      (candidate) => candidate.uses === 'docker/setup-buildx-action@v4',
    );
    expect(buildx?.with?.['cache-binary']).toBe(false);
    const builds = steps.filter(
      (candidate) => candidate.uses === 'docker/build-push-action@v7',
    );
    expect(builds).toHaveLength(2);
    for (const image of builds) {
      expect(image.env).toEqual(
        Object.fromEntries([
          ['DOCKER_BUILD_RECORD_UPLOAD', false],
          ['DOCKER_BUILD_SUMMARY', false],
        ]),
      );
      expect(image.with?.['cache-from']).toBe(
        expression(
          "steps.cache-login.outcome == 'success' && format('type=registry,ref={0}', steps.config.outputs.cache) || ''",
        ),
      );
      expect(image.with?.['cache-to']).toBeUndefined();
    }
  });

  // Buildx must start from the image the pull step fetched, because only that
  // pull falls back to Docker Hub.
  it('sets up Buildx with the pulled BuildKit image', () => {
    const { steps } = job(build, 'build');
    const pull = steps.find(
      (candidate) => candidate.name === 'Pull the BuildKit image',
    );
    if (pull === undefined) {
      throw new Error('missing step Pull the BuildKit image');
    }
    expect(pull.id).toBe('buildkit');
    // The pin is read from the merge commit, because the checked-out head
    // can predate the sync that added it.
    expect(pull.env?.MERGE_SHA).toBe(expression('github.sha'));
    const buildx = steps.find(
      (candidate) => candidate.uses === 'docker/setup-buildx-action@v4',
    );
    expect(steps.indexOf(pull)).toBeLessThan(steps.indexOf(buildx ?? pull));
    expect(buildx?.with).toEqual(
      Object.fromEntries([
        ['cache-binary', false],
        ['endpoint', expression('steps.buildkit.outputs.endpoint')],
        ['driver-opts', `image=${expression('steps.buildkit.outputs.image')}`],
      ]),
    );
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

describe('pr-preview build without the layer cache', () => {
  it('may fail to log in to the registry', () => {
    const login = job(build, 'build').steps.find(
      (candidate) => candidate.uses === 'docker/login-action@v4',
    );
    expect(login?.id).toBe('cache-login');
    expect(login?.['continue-on-error']).toBe(true);
  });

  it.each<[string, boolean]>([
    ['success', false],
    ['failure', true],
  ])('uploads the archive after a login %s, warning: %p', (login, warns) => {
    const ran = buildStepsRun(login);
    expect(ran).toContain('Upload the preview artifact');
    expect(ran.includes('Warn about the missing layer cache')).toBe(warns);
  });
});

describe('pr-preview deploy workflow', () => {
  it('runs after the build workflow and on a schedule, from the default branch only', () => {
    expect(deploy.on).toEqual(
      Object.fromEntries([
        ['workflow_run', { workflows: [build.name], types: ['completed'] }],
        ['schedule', [{ cron: '23 */6 * * *' }]],
        ['workflow_dispatch', null],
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
      url: expression('steps.verify.outputs.url'),
    });
    const checkout = preview.steps.find(
      (step) => step.uses === 'actions/checkout@v7',
    );
    expect(checkout?.with).toEqual({ 'persist-credentials': false });
    expect(deployText).not.toContain('actions/download-artifact');
    expect(deployText).not.toContain('ghcr.io');
  });

  it('runs host operations one at a time in request order', () => {
    expect(job(deploy, 'preview').concurrency).toEqual(QUEUE);
    expect(job(deploy, 'reconcile').concurrency).toEqual(QUEUE);
  });
});

describe('pr-preview reconcile job', () => {
  it.each<[string, string, boolean]>([
    ['davidvornholt/standards', 'schedule', false],
    ['davidvornholt/standards', 'workflow_dispatch', false],
    ['owner/app', 'schedule', true],
    ['owner/app', 'workflow_dispatch', true],
    ['owner/app', 'workflow_run', false],
  ])('reconciles in %s on %s: %p', (repository, eventName, runs) => {
    const context = Object.fromEntries([
      ['github.repository', repository],
      ['github.event_name', eventName],
    ]);
    expect(evaluateCondition(job(deploy, 'reconcile').if ?? '', context)).toBe(
      runs,
    );
  });

  it('reconciles in the environment', () => {
    const reconcile = job(deploy, 'reconcile');
    expect(Object.keys(deploy.jobs)).toEqual(['preview', 'reconcile']);
    expect(reconcile.environment).toEqual({ name: 'pr-preview' });
    expect(reconcile.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'write',
    });
  });

  it('removes a preview only after the host deployed it and the public check failed', () => {
    const preview = job(deploy, 'preview');
    // The pull request may have changed since the selection, so only a
    // recheck right before the deploy lets it send its command.
    const recheck = preview.steps.indexOf(stepWithId(preview, 'recheck'));
    expect(preview.steps[recheck + 1]?.id).toBe('deploy');
    expect(stepWithId(preview, 'recheck').if).toBe(
      "steps.select.outputs.mode == 'deploy' || steps.select.outputs.mode == 'destroy'",
    );
    expect(stepWithId(preview, 'deploy').if).toBe(
      "steps.recheck.outputs.current == 'true'",
    );
    expect(stepWithId(preview, 'verify').if).toBe(
      "steps.deploy.outcome == 'success'",
    );
    expect(stepWithId(preview, 'cleanup').if).toBe(
      "always() && steps.deploy.outcome == 'success' && steps.verify.outcome != 'success'",
    );
  });

  it('calls exactly the forced command contract', () => {
    const commands = [...deployText.matchAll(FORCED_COMMAND)]
      .map((match) => match.groups?.command ?? '')
      .toSorted((left, right) => left.localeCompare(right));
    expect(commands).toEqual([
      'deploy $PR_NUMBER $APP_IMAGE $MIGRATION_IMAGE $HEAD_SHA',
      'destroy $number',
      'destroy $PR_NUMBER',
      'destroy $PR_NUMBER',
      'list',
    ]);
  });

  it('gives each temporary file a distinct template that the cleanup removes', () => {
    const templates = [
      ...`${deployText}${sshText}`.matchAll(MKTEMP_TEMPLATE),
    ].map((match) => match.groups?.template ?? '');
    expect(templates.length).toBeGreaterThan(0);
    expect(new Set(templates).size).toBe(templates.length);
    for (const template of templates) {
      expect(template.startsWith('pr-preview-')).toBe(true);
    }
    expect(
      deployText.split('rm -rf -- "$RUNNER_TEMP"/pr-preview-*').length - 1,
    ).toBe(2);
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
      (manifest.addons['pr-preview']?.paths ?? []).flatMap((path) =>
        statSync(join(ACTUAL_UPSTREAM, path)).isDirectory()
          ? readdirSync(join(ACTUAL_UPSTREAM, path))
              .toSorted()
              .map((file) => `${path}/${file}`)
          : [path],
      ),
    );
  });
});

describe('pr-preview host operations', () => {
  // Only a successful build or a pull request that stopped qualifying
  // reaches the host or deletes artifacts. A failed build or a refused change
  // to the add-on's files only updates the comment, and a teardown whose pull
  // request qualifies again by the time SSH is set up does neither.
  it.each<[string, string, ReadonlyArray<boolean>]>([
    ['deploy', '', [true, false, true, true]],
    ['destroy', '', [true, true, true, true]],
    ['destroy', 'true', [true, false, false, true]],
    ['comment', '', [false, false, true, false]],
  ])(
    'in mode %s with the recheck saying %p connects, removes, comments, and prunes artifacts: %p',
    (mode, qualifies, [connects, removes, comments, prunes]) => {
      const preview = job(deploy, 'preview');
      const context = Object.fromEntries([
        ['steps.select.outputs.mode', mode],
        ['steps.recheck.outputs.qualifies', qualifies],
      ]);
      const comment = preview.steps.find(
        (step) => step.name === 'Update the preview comment',
      );
      const holds = (condition: string | undefined): boolean =>
        evaluateCondition(
          (condition ?? '').replace('always() && ', ''),
          context,
        );
      expect(holds(stepWithId(preview, 'ssh').if)).toBe(connects);
      expect(holds(stepWithId(preview, 'destroy').if)).toBe(removes);
      expect(holds(comment?.if)).toBe(comments);
      const prune = preview.steps.find(
        (step) => step.name === 'Delete stale preview artifacts',
      );
      expect(holds(prune?.if)).toBe(prunes);
    },
  );
});
