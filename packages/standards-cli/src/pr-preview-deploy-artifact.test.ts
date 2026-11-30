// The deploy trusts nothing in a build artifact that it hasn't checked: the
// archive must hold exactly the preview images of the built head, and the
// metadata must name them.

import { afterEach, describe, expect, it } from 'bun:test';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  ghFixtures,
  imageArchive,
  PR_PREVIEW_DEPLOY,
  type PreviewImage,
  runStep,
  zipArchive,
} from './pr-preview-test-support';

afterEach(cleanupTmpDirs);

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/u;

const REPOSITORY = 'owner/app';
const HEAD = 'a'.repeat(40);
const LABEL = 'io.example.app-preview';
const SOURCE = `https://github.com/${REPOSITORY}`;
const NAME = `pr-preview-7-${HEAD}-1`;
const LABELS = {
  'org.opencontainers.image.revision': HEAD,
  'org.opencontainers.image.source': SOURCE,
  [LABEL]: 'true',
};
const APP: PreviewImage = { tag: 'pr-preview-app:build', labels: LABELS };
const MIGRATION: PreviewImage = {
  tag: 'pr-preview-migration:build',
  labels: LABELS,
};

type ArtifactCase = {
  readonly images?: ReadonlyArray<PreviewImage>;
  readonly metadata?: (ids: ReadonlyArray<string>) => unknown;
  readonly extraEntry?: boolean;
  readonly artifact?: Record<string, unknown>;
};

const metadataFor = (ids: ReadonlyArray<string>) => ({
  version: 1,
  repository: REPOSITORY,
  pullRequest: 7,
  headSha: HEAD,
  images: { app: ids[0], migration: ids[1] ?? ids[0] },
});

const validate = (artifactCase: ArtifactCase = {}) => {
  const { archive, ids } = imageArchive(
    artifactCase.images ?? [APP],
    process.env,
  );
  const metadata = (artifactCase.metadata ?? metadataFor)(ids);
  const zip = zipArchive([
    ['images.tar.gz', archive],
    ['metadata.json', new TextEncoder().encode(JSON.stringify(metadata))],
    ...(artifactCase.extraEntry === true
      ? ([['extra.sh', new TextEncoder().encode('id\n')]] as const)
      : []),
  ]);
  const gh = ghFixtures();
  gh.set(`repos/${REPOSITORY}/actions/runs/100/artifacts?name=${NAME}`, {
    artifacts: [
      {
        id: 55,
        name: NAME,
        expired: false,
        sizeInBytes: zip.length,
        workflowRun: { id: 100, headSha: HEAD },
        ...artifactCase.artifact,
      },
    ],
  });
  gh.set(`repos/${REPOSITORY}/actions/artifacts/55/zip`, zip);
  const run = runStep(
    {
      file: PR_PREVIEW_DEPLOY,
      step: 'Download and validate the preview artifact',
      cwd: mkTmp('pr-preview-artifact-'),
      gh,
      env: [
        ['GH_TOKEN', 'token'],
        ['HEAD_SHA', HEAD],
        ['LABEL', LABEL],
        ['PLATFORM', 'linux/amd64'],
        ['PR_NUMBER', '7'],
        ['REPOSITORY', REPOSITORY],
        ['RUN_ATTEMPT', '1'],
        ['RUN_ID', '100'],
        ['SOURCE', SOURCE],
      ],
    },
    process.env,
  );
  return { ...run, ids };
};

describe('pr-preview deploy artifact validation', () => {
  it('outputs the image IDs of a valid app-only artifact', () => {
    const { result, outputs, ids } = validate();

    expect(result.status).toBe(0);
    expect(outputs.id).toBe('55');
    expect(outputs.app).toBe(ids[0]);
    expect(outputs.migration).toBe(ids[0]);
    expect(outputs.app).toMatch(IMAGE_ID);
  });

  it('outputs a separate migration image', () => {
    const { result, outputs, ids } = validate({ images: [APP, MIGRATION] });

    expect(result.status).toBe(0);
    expect(outputs.app).toBe(ids[0]);
    expect(outputs.migration).toBe(ids[1]);
  });

  it.each<[string, ArtifactCase]>([
    [
      'an image built from another head',
      {
        images: [
          {
            ...APP,
            labels: {
              ...LABELS,
              'org.opencontainers.image.revision': 'b'.repeat(40),
            },
          },
        ],
      },
    ],
    [
      'an image without the preview label',
      {
        images: [
          {
            ...APP,
            labels: { ...LABELS, [LABEL]: 'false' },
          },
        ],
      },
    ],
    [
      'an image for another architecture',
      { images: [{ ...APP, architecture: 'arm64' }] },
    ],
    [
      'an image with an unexpected tag',
      { images: [APP, { ...MIGRATION, tag: 'pr-preview-other:build' }] },
    ],
    [
      'metadata that names another image',
      {
        metadata: (ids) =>
          metadataFor([`sha256:${'0'.repeat(64)}`, ...ids.slice(1)]),
      },
    ],
    [
      'metadata with an extra field',
      { metadata: (ids) => ({ ...metadataFor(ids), extra: true }) },
    ],
    ['an artifact with an extra file', { extraEntry: true }],
    ['an expired artifact', { artifact: { expired: true } }],
    [
      'an artifact from another run',
      { artifact: { workflowRun: { id: 99, headSha: HEAD } } },
    ],
  ])('rejects %s', (_label, artifactCase) => {
    const { result, outputs } = validate(artifactCase);

    expect(result.status).not.toBe(0);
    expect(outputs.app).toBeUndefined();
  });
});
