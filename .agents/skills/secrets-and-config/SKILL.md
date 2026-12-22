---
name: secrets-and-config
description: Use when changing application configuration, environment variables, or generated development environments, or when decrypting or changing SOPS secret files.
---

# Secrets and configuration

A value is secret when disclosing it enables impersonation, data access, or cost. Secrets live only in SOPS-encrypted YAML. Every other value lives in plain configuration beside the code that reads it.

Never let a decrypted secret reach a command's output, not even through a filter, because the session transcript keeps it and filters miss multi-line values such as private keys. Pipe it into the command that needs it, or compare values by hash.

Explain each value where it is declared: a plain value in its configuration file, and a secret in the matching `*.example.yaml`, which mirrors the keys of the encrypted file, because an encrypted file can't carry readable comments.

For SOPS keys and recipients, CI secrets, and provider credentials, read the [secrets reference](../declarative-infra/references/secrets.md).

## Development environments

In a repository on the `bun` payload, `just dev-env-generate` (`bun standards dev-env`) generates each workspace's `.env.local` from three layers, keyed by workspace (`apps.<name>`, `packages.<name>`). `just dev-refresh` edits the dev secrets and then regenerates.

| Layer | File | Notes |
| --- | --- | --- |
| Plain | `config/dev.yaml` | Tracked |
| Secret | `secrets/dev.yaml` | Tracked and encrypted |
| Local | `config/dev.local.yaml` | Gitignored; overrides both others |

Make local changes in `config/dev.local.yaml`, because generation rewrites the whole `.env.local`.

A plain layer can reference one half of a broker-owned S3 credential pair instead of copying it, so the value never goes stale after the broker rotates it: `{ brokeredS3: <target>, key: <dotted.key>, part: access_key_id | secret_access_key }`. The reference resolves only when encrypted `secrets/dev.yaml` authorizes that pair in its reserved top-level `brokeredReferences` list as `<target>:<dotted.key>`.
