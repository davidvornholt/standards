// Which pull request events share the group whose newest run cancels the
// others. GitHub can start the runs of events seconds apart in any order, so
// an event that starts no job must not cancel another event's build.

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { PR_PREVIEW_BUILD } from './pr-preview-test-support';
import { evaluateCondition } from './workflow-condition-test-support';

const workflow = parseYaml(readFileSync(PR_PREVIEW_BUILD, 'utf8')) as {
  readonly on: Readonly<
    Record<string, { readonly types: ReadonlyArray<string> }>
  >;
  readonly concurrency: { readonly group: string };
  readonly jobs: Readonly<
    Record<'build' | 'teardown', { readonly if: string }>
  >;
};
const GROUP =
  /^\$\{\{ (?<ignored>[\s\S]+) &&\s+format\('pr-preview-build-ignored-\{0\}', github\.run_id\) \|\|\s+format\('pr-preview-build-\{0\}', github\.event\.pull_request\.number\) \}\}$/u;
const ignored = GROUP.exec(workflow.concurrency.group)?.groups?.ignored ?? '';

type Event = {
  readonly action: string;
  readonly draft?: boolean;
  readonly labels?: string;
  readonly label?: string;
  readonly base?: string;
  readonly previousBase?: string;
};

const evaluate = (event: Event) => {
  const context = Object.fromEntries([
    ['github.repository', 'owner/app'],
    ['github.event.repository.default_branch', 'main'],
    ['github.event.pull_request.head.repo.full_name', 'owner/app'],
    ['github.event.action', event.action],
    ['github.event.pull_request.draft', String(event.draft ?? false)],
    ['github.event.pull_request.labels', event.labels ?? 'pr-preview'],
    ['github.event.pull_request.base.ref', event.base ?? 'main'],
    ['github.event.label.name', event.label ?? ''],
    ['github.event.changes.base.ref.from', event.previousBase ?? ''],
  ]);
  return {
    builds: evaluateCondition(workflow.jobs.build.if, context),
    tearsDown: evaluateCondition(workflow.jobs.teardown.if, context),
    cancels: !evaluateCondition(ignored, context),
  };
};

const allEvents = (): ReadonlyArray<Event> =>
  Object.values(workflow.on)
    .flatMap(({ types }) => types)
    .flatMap((action) =>
      [true, false].flatMap((draft) =>
        ['', 'other', 'pr-preview,other'].flatMap((labels) =>
          ['main', 'stacked'].flatMap((base) => {
            const event = { action, draft, labels, base };
            if (action === 'labeled' || action === 'unlabeled') {
              return ['pr-preview', 'other'].map((label) => ({
                ...event,
                label,
              }));
            }
            return action === 'edited'
              ? ['', 'main', 'stacked'].map((previousBase) => ({
                  ...event,
                  previousBase,
                }))
              : [event];
          }),
        ),
      ),
    );

describe('pr-preview build events', () => {
  it.each<[string, Event, ReturnType<typeof evaluate>]>([
    [
      'a push to a draft',
      { action: 'synchronize', draft: true },
      { builds: false, tearsDown: false, cancels: false },
    ],
    [
      'marking ready',
      { action: 'ready_for_review' },
      { builds: true, tearsDown: false, cancels: true },
    ],
    [
      'a push to a ready pull request',
      { action: 'synchronize' },
      { builds: true, tearsDown: false, cancels: true },
    ],
    [
      'opening without the label',
      { action: 'opened', labels: '' },
      { builds: false, tearsDown: false, cancels: false },
    ],
    [
      'converting to draft',
      { action: 'converted_to_draft', draft: true },
      { builds: false, tearsDown: true, cancels: true },
    ],
    [
      'removing the label',
      { action: 'unlabeled', labels: '', label: 'pr-preview' },
      { builds: false, tearsDown: true, cancels: true },
    ],
  ])('handles %s', (_label, event, expected) => {
    expect(evaluate(event)).toEqual(expected);
  });

  it('cancels other runs exactly for events that start a job', () => {
    const wrong = allEvents().filter((event) => {
      const { builds, tearsDown, cancels } = evaluate(event);
      return cancels !== (builds || tearsDown);
    });
    expect(wrong).toEqual([]);
  });
});
