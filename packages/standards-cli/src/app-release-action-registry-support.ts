// The fake ghcr.io registry of the app-release action harness, and the host
// results its suites build: the curl stub serves manifests and blobs from
// $FAKE_DATA/registry/<repository>/<digest> and answers the bearer challenge.

import { createHash } from 'node:crypto';
import { write } from './cli-test-support';

export const REGISTRY_BEARER = 'registry-bearer-value';

export const writeRegistry = (
  root: string,
  registry: Readonly<Record<string, Readonly<Record<string, string>>>>,
) => {
  for (const [repository, blobs] of Object.entries(registry)) {
    for (const [digest, content] of Object.entries(blobs)) {
      write(root, `fake-data/registry/${repository}/${digest}`, content);
    }
  }
};

export const resultLine = (result: Record<string, unknown>): string =>
  `APP_RELEASE_RESULT ${JSON.stringify(result)}\n`;

// The status a host reports before a release: by default for a unit that
// pulls its images and has no live app yet.
export const statusOutput = (result: Record<string, unknown> = {}): string =>
  resultLine({
    unit: 'shop',
    result: 'status',
    apps: {},
    message: '',
    imageDelivery: 'pull',
    repositories: { web: 'ghcr.io/example/web' },
    ...result,
  });

export const sha256 = (content: string): string =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;

export type FakeImage = {
  readonly digest: string;
  readonly config: string;
  readonly layers: ReadonlyArray<string>;
  readonly blobs: Readonly<Record<string, string>>;
};

// A single-platform image whose layers are the given strings.
export const fakeImage = (
  name: string,
  layers: ReadonlyArray<string>,
): FakeImage => {
  const config = JSON.stringify({ architecture: 'arm64', os: 'linux', name });
  const descriptor = (content: string, mediaType: string) => ({
    mediaType,
    digest: sha256(content),
    size: content.length,
  });
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: descriptor(config, 'application/vnd.oci.image.config.v1+json'),
    layers: layers.map((layer) =>
      descriptor(layer, 'application/vnd.oci.image.layer.v1.tar+gzip'),
    ),
  });
  return {
    digest: sha256(manifest),
    config: sha256(config),
    layers: layers.map(sha256),
    blobs: Object.fromEntries(
      [manifest, config, ...layers].map((content) => [
        sha256(content),
        content,
      ]),
    ),
  };
};
