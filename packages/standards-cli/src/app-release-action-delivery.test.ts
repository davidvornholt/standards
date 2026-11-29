// Releases of units with imageDelivery = "ssh": the action reads the images from
// the registry, leaves out the layers the host holds, streams the blobs after
// the token, and sends every layer once more when the host lacks one.

import { describe, expect, it } from 'bun:test';
import process from 'node:process';
import {
  fakeImage,
  REGISTRY_BEARER,
  resultLine,
  statusOutput,
} from './app-release-action-registry-support';
import {
  createAppReleaseRunner,
  liveApp,
  OIDC_TOKEN,
  REGISTRY_TOKEN,
  sharedRun,
} from './app-release-action-test-support';

const runAction = createAppReleaseRunner(process.env);

const BASE_LAYER = 'base layer';
const live = fakeImage('live', [BASE_LAYER, 'live app layer']);
const next = fakeImage('next', [BASE_LAYER, 'next app layer']);
const registry = {
  'example/web': { ...live.blobs, ...next.blobs },
};
const hex = (digest: string) => digest.slice('sha256:'.length);
const blobNames = (digests: ReadonlyArray<string>) =>
  digests
    .map(hex)
    .sort((left, right) => left.localeCompare(right))
    .join('\n')
    .concat('\n');

const deliveredStatus = statusOutput({
  imageDelivery: 'ssh',
  apps: { web: liveApp(live.digest, null) },
});
const releasedResult = resultLine({
  unit: 'shop',
  result: 'released',
  apps: { web: liveApp(next.digest, live.digest) },
  message: '',
});

const delivered = sharedRun(() =>
  runAction({
    inputs: { images: `web@${next.digest}\n` },
    statusCall: { output: deliveredStatus },
    registry,
    sshOutput: releasedResult,
  }),
);

describe('a delivered release', () => {
  it('streams the manifest, config, and only the layers the host lacks', () => {
    const run = delivered();

    expect(run.result.status).toBe(0);
    const [status, release] = run.calls('ssh');
    expect(status?.args.at(-1)).toBe('status');
    expect(status?.files.blobs).toBeUndefined();
    expect(release?.args.at(-1)).toBe(`release web@${next.digest}`);
    expect(release?.stdin).toBe(`${OIDC_TOKEN}\n`);
    expect(release?.files.blobs).toBe(
      blobNames([next.digest, next.config, next.layers[1] ?? '']),
    );
    expect(run.output).toStartWith('result=released\n');
  });

  it('trades the registry token for a pull token outside argv', () => {
    const run = delivered();

    const curl = run.calls('curl');
    const tokenRequests = curl.filter(
      (call) => call.args.at(-1) === 'https://ghcr.io/token',
    );
    expect(tokenRequests.length).toBeGreaterThan(0);
    const basic = Buffer.from(`release-bot:${REGISTRY_TOKEN}`).toString(
      'base64',
    );
    for (const call of tokenRequests) {
      expect(call.stdin).toBe(`Authorization: Basic ${basic}\n`);
    }
    for (const call of [...curl, ...run.calls('ssh')]) {
      expect(call.args.join(' ')).not.toContain(REGISTRY_TOKEN);
      expect(call.args.join(' ')).not.toContain(basic);
      expect(call.args.join(' ')).not.toContain(REGISTRY_BEARER);
      expect(call.files.env ?? '').not.toContain(REGISTRY_TOKEN);
    }
    expect(run.log).not.toContain(REGISTRY_TOKEN);
    expect(run.log).not.toContain(REGISTRY_BEARER);
  });
});

describe('a host that names another token endpoint', () => {
  // The stdin of every token request of a delivered release from repository.
  const tokenRequestInputs = (options: {
    readonly repository: string;
    readonly registryRealm?: string;
  }) => {
    const run = runAction({
      inputs: { images: `web@${next.digest}\n` },
      statusCall: {
        output: statusOutput({
          imageDelivery: 'ssh',
          repositories: { web: options.repository },
          apps: {
            web: liveApp(live.digest, null, 'green', options.repository),
          },
        }),
      },
      registry,
      ...(options.registryRealm === undefined
        ? {}
        : { registryRealm: options.registryRealm }),
      sshOutput: releasedResult,
    });
    return {
      status: run.result.status,
      inputs: run
        .calls('curl')
        .filter((call) => call.args.at(-1)?.endsWith('/token'))
        .map((call) => call.stdin),
    };
  };

  it('gets no registry token for another registry', () => {
    const { status, inputs } = tokenRequestInputs({
      repository: 'registry.example.com/example/web',
    });

    expect(status).toBe(0);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.filter((input) => input !== '')).toEqual([]);
  });

  it('gets no registry token for another realm of ghcr.io', () => {
    const { status, inputs } = tokenRequestInputs({
      repository: 'ghcr.io/example/web',
      registryRealm: 'https://token.example.com/token',
    });

    expect(status).toBe(0);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.filter((input) => input !== '')).toEqual([]);
  });
});

describe('an incomplete delivery', () => {
  it('releases once more with every layer', () => {
    const run = runAction({
      inputs: { images: `web@${next.digest}\n` },
      statusCall: { output: deliveredStatus },
      registry,
      hostCalls: [
        {
          status: 1,
          output: resultLine({
            unit: 'shop',
            result: 'failed',
            apps: { web: liveApp(live.digest, null) },
            message:
              'incomplete delivery: web: the host lacks a layer the release left out',
          }),
        },
        { output: releasedResult },
      ],
    });

    expect(run.result.status).toBe(0);
    const [, first, second] = run.calls('ssh');
    expect(first?.files.blobs).toBe(
      blobNames([next.digest, next.config, next.layers[1] ?? '']),
    );
    expect(second?.args.at(-1)).toBe(`release web@${next.digest}`);
    expect(second?.files.blobs).toBe(
      blobNames([next.digest, next.config, ...next.layers]),
    );
    expect(run.log).toContain('releasing again with every layer');
    expect(run.output).toStartWith('result=released\n');
  });

  it('does not retry another failure', () => {
    const run = runAction({
      inputs: { images: `web@${next.digest}\n` },
      statusCall: { output: deliveredStatus },
      registry,
      sshStatus: 1,
      sshOutput: resultLine({
        unit: 'shop',
        result: 'failed',
        apps: { web: liveApp(live.digest, null) },
        message: 'health check timed out',
      }),
    });

    expect(run.result.status).toBe(1);
    expect(run.calls('ssh')).toHaveLength(2);
  });
});

describe('a delivered release that cannot start', () => {
  it('fails before the release when the registry lacks a blob', () => {
    const { [next.config]: _config, ...withoutConfig } =
      registry['example/web'];
    const run = runAction({
      inputs: { images: `web@${next.digest}\n` },
      statusCall: { output: deliveredStatus },
      registry: { 'example/web': withoutConfig },
    });

    expect(run.result.status).toBe(1);
    expect(run.log).toContain(
      '::error title=App release::Reading the released images from the registry failed',
    );
    expect(run.calls('ssh').map((call) => call.args.at(-1))).toEqual([
      'status',
    ]);
  });

  it('fails for an app the unit does not have', () => {
    const run = runAction({
      inputs: { images: `worker@${next.digest}\n` },
      statusCall: { output: deliveredStatus },
      registry,
    });

    expect(run.result.status).toBe(1);
    expect(run.log).toContain(
      'Unit shop on prod-1.example.com has no app worker.',
    );
    expect(run.calls('ssh')).toHaveLength(1);
  });

  it('stops when the status call fails', () => {
    const run = runAction({
      statusCall: { output: '', status: 255 },
    });

    expect(run.result.status).toBe(255);
    expect(run.log).toContain(
      'Reading the status of unit shop before the release failed with exit code 255',
    );
    expect(run.calls('ssh')).toHaveLength(1);
  });

  it('stops without a valid status result', () => {
    const run = runAction({ statusCall: { output: 'no result\n' } });

    expect(run.result.status).toBe(1);
    expect(run.log).toContain(
      'The host returned no valid status for unit shop',
    );
    expect(run.calls('ssh')).toHaveLength(1);
  });
});

describe('a host without an image delivery mode', () => {
  it('pulls, like a unit with imageDelivery = "pull"', () => {
    const run = runAction({
      statusCall: {
        output: resultLine({
          unit: 'shop',
          result: 'status',
          apps: {},
          message: '',
        }),
      },
      sshOutput: releasedResult.replace(next.digest, live.digest),
      inputs: { images: `web@${live.digest}\n` },
    });

    expect(run.result.status).toBe(0);
    expect(run.calls('ssh').at(-1)?.files.blobs).toBeUndefined();
    expect(
      run.calls('curl').filter((call) => call.args.at(-1)?.includes('ghcr.io')),
    ).toEqual([]);
  });
});
