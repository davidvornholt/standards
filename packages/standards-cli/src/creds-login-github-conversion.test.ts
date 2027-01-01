import { describe, expect, it } from 'bun:test';
import { parseConversion } from './creds-login-github-manifest';

describe('GitHub App manifest conversion validation', () => {
  it.each([
    ['non-integer App id', { id: 7.5 }],
    ['empty owner', { owner: { login: '' } }],
    ['empty slug', { slug: '' }],
    ['empty URL', { html_url: '' }],
    ['empty client id', { client_id: '' }],
    ['empty private key', { pem: '' }],
  ])('rejects a %s', (_, replacement) => {
    expect(
      parseConversion({
        id: 7,
        slug: 'standards-broker',
        html_url: 'https://github.com/apps/standards-broker',
        client_id: 'Iv1.abc',
        pem: 'private-key',
        owner: { login: 'davidvornholt' },
        ...replacement,
      }),
    ).toBeNull();
  });
});
