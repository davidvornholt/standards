// The deploy trusts nothing in a build artifact that it hasn't checked: the
// archive must hold exactly the preview image of the built head under
// exactly the preview name, and the metadata must name it.

import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { cleanupTmpDirs, mkTmp } from './cli-test-support';
import {
  type ArchiveShape,
  ghFixtures,
  imageArchive,
  PR_PREVIEW_BUILD,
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
// A distinct label gives a second image its own config and ID.
const MIGRATION: PreviewImage = {
  tag: 'pr-preview-migration:build',
  labels: { ...LABELS, 'io.example.role': 'migration' },
};

type ArtifactCase = {
  readonly images?: ReadonlyArray<PreviewImage>;
  readonly shape?: (ids: ReadonlyArray<string>) => ArchiveShape;
  readonly transform?: (script: string) => string;
  readonly metadata?: (ids: ReadonlyArray<string>) => unknown;
  readonly extraEntry?: boolean;
  readonly artifact?: Record<string, unknown>;
};

const metadataFor = (ids: ReadonlyArray<string>) => ({
  version: 1,
  repository: REPOSITORY,
  pullRequest: 7,
  headSha: HEAD,
  images: { app: ids[0], migration: ids[0] },
});

const hexOf = (id: string | undefined): string =>
  (id ?? '').slice('sha256:'.length);

const validate = (artifactCase: ArtifactCase = {}) => {
  const images = artifactCase.images ?? [APP];
  const { ids } = imageArchive(images, process.env);
  const { archive } = imageArchive(
    images,
    process.env,
    artifactCase.shape?.(ids) ?? {},
  );
  const metadata = (artifactCase.metadata ?? metadataFor)(ids);
  const zip = zipArchive([
    ['images.tar.gz', archive],
    [
      'metadata.json',
      new TextEncoder().encode(
        typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
      ),
    ],
    ...(artifactCase.extraEntry === true
      ? ([['extra.sh', new TextEncoder().encode('id\n')]] as const)
      : []),
  ]);
  return { ...validateZip(zip, artifactCase), ids };
};

const validateZip = (zip: Uint8Array, artifactCase: ArtifactCase = {}) => {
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
  return runStep(
    {
      file: PR_PREVIEW_DEPLOY,
      step: 'Download and validate the preview artifact',
      cwd: mkTmp('pr-preview-artifact-'),
      gh,
      transform: artifactCase.transform,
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
};

describe('pr-preview deploy artifact validation', () => {
  it('accepts the build step’s artifact and outputs its image ID', () => {
    const cwd = mkTmp('pr-preview-package-');
    const { archive, ids } = imageArchive([APP], process.env);
    writeFileSync(join(cwd, 'app.tar.gz'), archive);
    const build = runStep(
      {
        file: PR_PREVIEW_BUILD,
        step: 'Package the preview artifact',
        cwd,
        gh: ghFixtures(),
        env: [
          ['PR_PREVIEW_HEAD_SHA', HEAD],
          ['PR_PREVIEW_PULL_REQUEST', '7'],
          ['REPOSITORY', REPOSITORY],
        ],
        tools: [
          ['git', '#!/usr/bin/env bash\necho "$PR_PREVIEW_HEAD_SHA"'],
          [
            'docker',
            '#!/usr/bin/env bash\n[[ "$*" == "image save pr-preview-app:build" ]] && gzip -dc app.tar.gz',
          ],
        ],
      },
      process.env,
    );
    expect(build.result.status).toBe(0);
    const { path } = build.outputs;
    if (!path) {
      throw new Error('The build did not output its artifact path');
    }
    const { result, outputs } = validateZip(
      zipArchive([
        ['images.tar.gz', readFileSync(join(path, 'images.tar.gz'))],
        ['metadata.json', readFileSync(join(path, 'metadata.json'))],
      ]),
    );

    expect(result.status).toBe(0);
    expect(outputs.id).toBe('55');
    expect(outputs.app).toBe(ids[0]);
    expect(outputs.app).toMatch(IMAGE_ID);
  });

  it('accepts the names that index.json and repositories give the image', () => {
    const { result, outputs, ids } = validate({
      shape: (imageIds): ArchiveShape => ({
        index: {
          schemaVersion: 2,
          manifests: [
            {
              annotations: {
                'io.containerd.image.name':
                  'docker.io/library/pr-preview-app:build',
                'org.opencontainers.image.ref.name': 'build',
              },
            },
          ],
        },
        repositories: {
          'pr-preview-app': { build: hexOf(imageIds[0]) },
        },
        extraMembers: [['oci-layout', '{"imageLayoutVersion":"1.0.0"}']],
      }),
    });

    expect(result.status).toBe(0);
    expect(outputs.app).toBe(ids[0]);
  });
});

describe('pr-preview deploy artifact limits', () => {
  it.each<[string, string, string]>([
    ['the download', 'archive_limit=1610612736', 'artifact.zip is larger than'],
    ['the metadata', 'metadata_limit=65536', 'metadata.json is larger than'],
    [
      'the unpacked archive',
      'unpacked_limit=2147483648',
      'unpacks to more than 2 GiB',
    ],
    ['the member list', 'listing_limit=1048576', 'members.txt is larger than'],
    [
      'a member such as manifest.json',
      'member_limit=1048576',
      'member-manifest.json is larger than',
    ],
  ])('stops reading %s at its limit', (_label, limit, message) => {
    const { result, outputs } = validate({
      transform: (script) =>
        script.replace(limit, `${limit.slice(0, limit.indexOf('='))}=16`),
      // GitHub's reported size can't be trusted to cap the download.
      artifact: { sizeInBytes: 1 },
    });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain(message);
    expect(outputs.app).toBeUndefined();
  });
});

describe('pr-preview deploy artifact rejections', () => {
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
      'a valid image that also carries another tag',
      { images: [{ ...APP, extraTags: ['nginx:latest'] }] },
    ],
    [
      'an index that names another image',
      {
        shape: () => ({
          index: {
            manifests: [
              { annotations: { 'io.containerd.image.name': 'nginx:latest' } },
            ],
          },
        }),
      },
    ],
    [
      'an index that names another reference',
      {
        shape: () => ({
          index: {
            manifests: [
              {
                annotations: {
                  'io.containerd.image.name': 'pr-preview-app:build',
                  'org.opencontainers.image.ref.name': 'latest',
                },
              },
            ],
          },
        }),
      },
    ],
    [
      'a repositories file that names another image',
      {
        shape: (ids) => ({
          repositories: { nginx: { latest: hexOf(ids[0]) } },
        }),
      },
    ],
    [
      'a member that appears twice',
      { shape: () => ({ duplicate: 'manifest.json' }) },
    ],
    [
      'an unexpected member',
      { shape: () => ({ extraMembers: [['run.sh', 'id\n']] }) },
    ],
    [
      'a separate migration image beside the app image',
      { images: [APP, MIGRATION] },
    ],
    [
      'metadata that names a separate migration image',
      {
        metadata: (ids) => ({
          ...metadataFor(ids),
          images: { app: ids[0], migration: `sha256:${'0'.repeat(64)}` },
        }),
      },
    ],
    [
      'metadata that names another image',
      {
        metadata: () => metadataFor([`sha256:${'0'.repeat(64)}`]),
      },
    ],
    [
      'metadata with an extra field',
      { metadata: (ids) => ({ ...metadataFor(ids), extra: true }) },
    ],
    [
      'metadata with a second JSON document',
      {
        metadata: (ids) =>
          `${JSON.stringify(metadataFor(ids))}\n${JSON.stringify(metadataFor(ids))}`,
      },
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
