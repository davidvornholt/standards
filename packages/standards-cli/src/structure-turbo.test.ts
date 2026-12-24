import { afterEach, describe, expect, it } from 'bun:test';
import {
  buildConsumer,
  CANONICAL_TURBO_TASKS,
  cleanupStructureTmps,
  ROOT_LINT_TASKS,
  turboJson,
  writeInto as write,
} from './structure-test-support';
import { collectTurboProblems } from './structure-turbo';

afterEach(cleanupStructureTmps);

const missing = (key: string, file = 'turbo.json'): string =>
  `${file}: add "transit" to the "dependsOn" of task "${key}"; otherwise Turbo can replay its cached result after a change to a workspace package it uses`;
const DEFINE_TRANSIT =
  'turbo.json: define the task "transit" as { "dependsOn": ["^transit"] } without "inputs"; the tasks "check-types", "test", "test:browser" depend on it so that their hashes cover the files of every workspace package they use';
const removeOverride = (key: string): string =>
  `turbo.json: remove task "${key}"; an override of "transit" can drop the files of a package's dependencies from the hashes of the tasks that depend on it`;
const WORKSPACE_TRANSIT =
  'apps/web/turbo.json: remove task "transit"; an override of "transit" can drop the files of this package\'s dependencies from the hashes of the tasks that depend on it';

const TRANSIT = { transit: { dependsOn: ['^transit'] } };

const collect = (
  tasks: Record<string, unknown>,
  workspaceTasks?: Record<string, unknown>,
): Promise<ReadonlyArray<string>> => {
  const consumer = buildConsumer();
  write(consumer, 'turbo.json', turboJson({ ...ROOT_LINT_TASKS, ...tasks }));
  if (workspaceTasks === undefined) {
    return collectTurboProblems(consumer);
  }
  write(
    consumer,
    'apps/web/turbo.json',
    JSON.stringify({ extends: ['//'], tasks: workspaceTasks }),
  );
  return collectTurboProblems(consumer, ['apps/web', 'packages/ui']);
};

describe('collectTurboProblems dependency hashes', () => {
  it.each([
    [
      'gate tasks that depend on transit',
      {
        ...TRANSIT,
        'check-types': { dependsOn: ['build', '^build', 'transit'] },
        test: { dependsOn: ['^transit'] },
        'test:browser': { dependsOn: ['build', 'transit'] },
        'web#test': { dependsOn: ['web#build', 'transit'] },
      },
    ],
    [
      'uncached gate tasks without transit',
      { 'test:browser': { cache: false }, 'web#test': { cache: false } },
    ],
    ['tasks the gate does not run', { 'test:watch': { outputs: [] } }],
    ['a root task', { ...TRANSIT, '//#test': { outputs: [] } }],
  ])('accepts %s', async (_label, tasks) => {
    expect(await collect(tasks)).toEqual([]);
  });

  it.each([
    [
      'gate tasks without transit',
      { 'check-types': { dependsOn: ['build', '^build'] }, test: {} },
      [DEFINE_TRANSIT, missing('check-types'), missing('test')],
    ],
    [
      'upstream builds, which an override along the chain can break',
      {
        ...TRANSIT,
        build: { dependsOn: ['^build'] },
        test: { dependsOn: ['^build'] },
      },
      [missing('test')],
    ],
    [
      'a package override that drops transit',
      {
        ...CANONICAL_TURBO_TASKS,
        'web#test': { dependsOn: ['other#build'] },
      },
      [missing('web#test')],
    ],
    [
      'a transit task with narrowed inputs',
      {
        ...CANONICAL_TURBO_TASKS,
        transit: { dependsOn: ['^transit'], inputs: ['src/**'] },
      },
      [DEFINE_TRANSIT],
    ],
    [
      'a transit task that does not recurse',
      { ...CANONICAL_TURBO_TASKS, transit: {} },
      [DEFINE_TRANSIT],
    ],
    [
      'a package override of transit',
      { ...CANONICAL_TURBO_TASKS, 'ui#transit': { outputs: [] } },
      [removeOverride('ui#transit')],
    ],
  ])('rejects %s', async (_label, tasks, expected) => {
    expect(await collect(tasks)).toEqual(expected);
  });
});

describe('collectTurboProblems workspace turbo.json', () => {
  it.each([
    ['narrowed inputs', { test: { inputs: ['src/**'] } }],
    ['dependencies that keep transit', { test: { dependsOn: ['transit'] } }],
    [
      'dependencies that extend the root ones',
      { test: { dependsOn: ['$TURBO_EXTENDS$', 'build'] } },
    ],
    ['an uncached task', { test: { cache: false, dependsOn: [] } }],
  ])('accepts %s', async (_label, workspaceTasks) => {
    expect(await collect(CANONICAL_TURBO_TASKS, workspaceTasks)).toEqual([]);
  });

  it.each([
    [
      'dependencies that replace the root ones',
      { test: { dependsOn: ['build'] } },
      [missing('test', 'apps/web/turbo.json')],
    ],
    [
      'a dependency override of a task the root leaves uncached',
      { 'test:browser': { dependsOn: ['build'] } },
      [],
    ],
    ['a transit override', { transit: {} }, [WORKSPACE_TRANSIT]],
  ])('handles %s', async (_label, workspaceTasks, expected) => {
    expect(
      await collect(
        { ...CANONICAL_TURBO_TASKS, 'test:browser': { cache: false } },
        workspaceTasks,
      ),
    ).toEqual(expected);
  });
});
