# SOPS keys and provider credentials

This applies to every repository with encrypted secrets, with or without hosts. The [secrets-and-config skill](../../secrets-and-config/SKILL.md) covers which values are secret and how development environments are generated.

A repository on the `bun` payload uses `just secrets`: `edit <target>`, `updatekeys <target>` to re-encrypt for the recipients `.sops.yaml` now lists, `age-create`, and `age-recipient`. After you remove a recipient, also run `sops rotate -i <file>`, because `updatekeys` keeps the data key, which the removed key can still decrypt from git history. A target `<name>` is `secrets/<name>.yaml` or `infra/hosts/<name>/secrets.yaml`. A repository on the core payload runs `sops` and `age-keygen` on the files directly.

## Identities and recipients

- A personal identity is an age key at `~/.config/sops/age/keys.txt`, one per person and machine. Every creation rule includes all of them, so they can re-encrypt a file when another key is lost.
- An automation identity is one key per consumer repository, whose private half lives only in that consumer's secret store. Add it only to the files the automation reads.
- In `.sops.yaml`, give each recipient a named anchor that alone identifies the key, by person and machine (`&alice-work-laptop`) or by purpose, and a comment that says what it is.

Create an automation key in a temporary directory, so its private half ends up only in the secret store:

```sh
d=$(mktemp -d)
just secrets age-create "$d/key"    # prints the recipient; core payload: age-keygen -o "$d/key"
grep AGE-SECRET-KEY "$d/key" | gh secret set SOPS_AGE_KEY
rm -rf "$d"
```

## GitHub Actions

`SOPS_AGE_KEY` is a repository's only native Actions secret. Every other CI secret lives in SOPS and is decrypted with the synced [`sops-secret` action](../../../../.github/actions/sops-secret/action.yml), which pins sops and masks the value.

The Standards gate's settings check reads with the workflow token. Don't give it a credential: an installation token sees no more.

## Brokered provider credentials

`bun standards creds` creates Cloudflare API tokens and GitHub App credentials and writes them straight into SOPS files. Its help, output, and errors explain the options and remedies. Don't create a credential by hand in a dashboard when the broker can make it.

An R2 S3 pair (`--s3`) is used against `https://<account_id>.r2.cloudflarestorage.com`, or `https://<account_id>.eu.r2.cloudflarestorage.com` for the EU jurisdiction.

### GitHub App

- Each owning user or organization has one private broker App, installed only on selected repositories, with exactly Contents write, Metadata read, Pull requests write, and Workflows write. These permissions are what the private key in every consumer's `secrets/ci.yaml` can reach, because a workflow's `permission-*` inputs only narrow a token.
- To give every App another permission, change `creds-login-github-manifest.ts` and also the settings page of each existing App, because the manifest is read only when an App is created. Each installation's owner must then approve it.
- A permission that only one owner's workflows need is set on that owner's App alone and recorded in the repository whose workflows use it.

GitHub App keys rotate by hand, in this order:

1. Create a new private key on the App's settings page.
2. Replace `private_key` in the owner's `github` entry of the broker store, whose path `bun standards creds status` prints. Updating the store first keeps a later `creds add github` from restoring the revoked key.
3. Update every SOPS file that holds the key, and check that workflows can create tokens with it.
4. Revoke the old key.

### Cloudflare tokens

- Tokens last a year. `creds apply` renews those with less than 30 days left and revokes those whose SOPS key you deleted. Nothing renews on its own, so a private repository runs `creds watch --issues` on a schedule. Its issues name private repositories and their secret keys.
- After a renewal, the old token keeps working until its own expiry. Deploy the new one before then.
- The report of unmanaged tokens covers the whole account, so unrelated tokens in it are no failure. A credential you replaced by hand stays live until you revoke it.
- Each machine has its own bootstrap token named `standards-broker`. Leave those of other machines alone, and don't rename them, because the name protects them from being revoked.
