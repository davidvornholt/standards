import { afterEach, describe, expect, it } from 'bun:test';
import {
  buildConsumer,
  cleanupStructureTmps,
  ROOT_LINT_TASKS,
  turboJson,
  writeInto as write,
} from './structure-test-support';
import { collectTurboProblems } from './structure-turbo';

afterEach(cleanupStructureTmps);

const problem = (key: string): string =>
  `turbo.json: make task "${key}" depend on the workspace packages it uses, for example with "dependsOn": ["transit"] and a task "transit": { "dependsOn": ["^transit"] } that no package defines as a script; otherwise Turbo replays its cached result after a change to such a package`;

const collect = (
  tasks: Record<string, unknown>,
): Promise<ReadonlyArray<string>> => {
  const consumer = buildConsumer();
  write(consumer, 'turbo.json', turboJson({ ...ROOT_LINT_TASKS, ...tasks }));
  return collectTurboProblems(consumer);
};

const TRANSIT = { transit: { dependsOn: ['^transit'] } };
const BUILD = { build: { dependsOn: ['^build'], outputs: ['dist/**'] } };

describe('collectTurboProblems dependency hashes', () => {
  it.each([
    [
      'a transit task',
      {
        ...TRANSIT,
        'check-types': { dependsOn: ['transit'] },
        test: { dependsOn: ['transit'] },
      },
    ],
    [
      'an upstream transit task',
      { ...TRANSIT, test: { dependsOn: ['^transit'] } },
    ],
    ['upstream tests', { test: { dependsOn: ['^test'] } }],
    [
      'upstream builds',
      { ...BUILD, 'check-types': { dependsOn: ['build', '^build'] } },
    ],
    [
      'upstream type checks that depend on upstream builds',
      {
        ...BUILD,
        test: { dependsOn: ['^check-types'] },
        'check-types': { dependsOn: ['^build'] },
      },
    ],
    [
      'a browser suite that depends on its own build',
      { ...BUILD, 'test:browser': { dependsOn: ['build'] } },
    ],
    [
      'a package override that depends on its own build override',
      {
        ...TRANSIT,
        ...BUILD,
        test: { dependsOn: ['transit'] },
        'web#build': { dependsOn: ['^build'] },
        'web#test': { dependsOn: ['web#build'] },
      },
    ],
    [
      'an uncached browser suite without dependencies',
      { 'test:browser': { cache: false } },
    ],
    ['tasks the gate does not run', { 'test:watch': { cache: true } }],
  ])('accepts %s', async (_label, tasks) => {
    expect(await collect(tasks)).toEqual([]);
  });

  it.each([
    [
      'no dependencies',
      { 'check-types': {}, test: { outputs: [] } },
      ['check-types', 'test'],
    ],
    [
      'only its own package tasks',
      { ...BUILD, build: {}, test: { dependsOn: ['build'] } },
      ['test'],
    ],
    [
      'an upstream task that covers only direct dependencies',
      { build: { outputs: ['dist/**'] }, test: { dependsOn: ['^build'] } },
      ['test'],
    ],
    [
      'an undefined upstream task',
      { test: { dependsOn: ['^transit'] } },
      ['test'],
    ],
    [
      'a package override that drops the generic dependencies',
      {
        ...TRANSIT,
        test: { dependsOn: ['transit'] },
        'web#test': { outputs: [] },
      },
      ['web#test'],
    ],
    [
      'a cached browser suite',
      { 'test:browser': { dependsOn: ['//#lint'] } },
      ['test:browser'],
    ],
    [
      'a cycle of own package tasks',
      {
        test: { dependsOn: ['check-types'] },
        'check-types': { dependsOn: ['test'] },
      },
      ['test', 'check-types'],
    ],
  ])('rejects %s', async (_label, tasks, keys) => {
    expect(await collect(tasks)).toEqual(keys.map(problem));
  });
});
