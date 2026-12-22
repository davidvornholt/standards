# Pull request previews

An open, non-draft, same-repository pull request labeled `pr-preview` gets `https://<pr>.pr.<domain>` with its own container and, if the app has one, its own database. The preview is destroyed when the pull request stops qualifying.

| Part | Where |
| --- | --- |
| The engine: isolation, capacity, the forced SSH command, and what a deploy does | [`infra/modules/pr-previews`](https://github.com/davidvornholt/personal-infra/tree/main/infra/modules/pr-previews) in davidvornholt/personal-infra, which prod-2 runs for every app |
| An app's previews on the host | prod-2's [`previews.nix`](https://github.com/davidvornholt/personal-infra/blob/main/infra/hosts/prod-2/previews.nix) |
| Build and deploy workflows | The standards add-on `pr-preview`, synced to the app repository |
| An app's values for the workflows | `.github/pr-preview.json` in the app repository |

Never write or fork preview workflows in an app repository.

## Decisions

- Previews run on a host that runs nothing else, so unreviewed code never runs beside production.
- The set of active previews is the one exception to keeping desired state in git. The engine keeps it in a file on the host and rebuilds with `--impure` to read it, so `nix flake check` sees no previews.
- A preview deploys without waiting for the quality gate, which would delay it by minutes. That is acceptable because a preview holds only sample data and its own sign-in.
- Anyone who can push a branch is trusted to run code in the build job. The deploy key is what needs protection, so only the `pr-preview` environment can decrypt it, and only default-branch runs can use that environment. Never run pull request code in a job that uses it.
- The deploy and the host trust nothing from the build except the image archive, which each of them validates.

## Add previews to an app

1. Create the `pr-preview` GitHub Environment, limited to the default branch, with an age key as `SOPS_AGE_KEY`. That key differs from production's and decrypts only the SOPS file with the preview deploy key.
2. Write `.github/pr-preview.json`. The add-on's `pr-preview-config` action describes and validates each field. `label` is the image label the engine expects for the app, and `cache` is the layer cache that production's image build writes. `image.target`, `smoke.extraRoles`, and `prepare`, a script that writes a file the image build needs, are optional.

   ```json
   {
     "domain": "pr.example.com",
     "healthPath": "/api/health",
     "host": { "name": "prod-2.example.com", "user": "root", "publicKey": "ssh-ed25519 AAAA..." },
     "deployKey": { "file": "secrets/pr-preview.yaml", "path": "ci.ssh_private_key", "fingerprint": "SHA256:..." },
     "platform": "linux/amd64",
     "label": "io.example.app-preview",
     "cache": "ghcr.io/owner/app:buildcache",
     "image": { "dockerfile": "Dockerfile", "context": ".", "target": "runner" },
     "smoke": { "script": "scripts/pr-preview-smoke.sh", "postgres": true, "extraRoles": ["app_agent"] },
     "prepare": "scripts/pr-preview-prepare.sh"
   }
   ```

3. Write the smoke hook, which runs against the built image before it is uploaded. Source `.github/pr-preview-smoke/lib.sh`, which runs the image the way the engine does, and pass it the migration command, environment, and memory limit from the app's `previews.nix` entry:

   ```bash
   #!/usr/bin/env bash
   set -euo pipefail
   source .github/pr-preview-smoke/lib.sh

   pr_preview_migrate_and_seed --env=APP_TIME_ZONE=Europe/Berlin -- bun run db:migrate:deploy
   # Inert values stand in for the app's secrets.
   pr_preview_start_app 768m \
     --env=APP_URL="$PR_PREVIEW_URL" \
     --env=AUTH_SECRET=0000000000000000000000000000000000000000000000000000000000000000
   pr_preview_wait_healthy
   test "$(jq -r .status <<<"$pr_preview_health_response")" = ok
   ```

4. Select the add-on with `"addons": ["pr-preview"]` in `sync-standards.local.json`, sync, and add a `.github/actionlint.yaml` ignore for the `queue` key in `pr-preview-deploy.yml`, which actionlint 1.7.12 doesn't know.
5. Add the app to `previews.nix`, and add a `*.pr.<domain>` DNS record that points at the host. Don't proxy the record, because Caddy answers an ACME challenge for each preview. Deploy the host before the first preview.

A preview runs under a UID that the image doesn't know, with a read-only root, so every runtime file must be readable by any user. When the engine changes how it runs an image, change `lib.sh` to match.

## Sign-in and sample data

A reviewer should see the signed-in app with data in it. Don't add a preview-only way around sign-in to the app.

- Previews sign in through one OAuth app of their own. Register `https://pr.<domain>/<callback path>` there for each app and turn on wildcard matching for it, or GitHub rejects the callback from `<pr>.pr.<domain>`. Never give a preview production's OAuth credentials, and keep the app's allowed-account restriction.
- Production cookies with a `Domain` attribute also reach `<pr>.pr.<domain>`, so production's session cookies must be host-only.
- The server's calls to the sign-in provider are a preview's only way to the internet, through the proxy in `HTTPS_PROXY`. Bun's `fetch` honors that variable, and Node's needs `NODE_USE_ENV_PROXY=1`. Read [App egress](https://github.com/davidvornholt/personal-infra/blob/main/docs/app-egress.md) before you allow another host.
- The image's working directory has a `db:seed:preview` package script, which runs after the migrations of every deploy. It fills an empty database with made-up data and changes nothing in one that has data, so a redeploy keeps what a reviewer changed. Never run it outside previews.

## When a preview is missing or stays

- A failed build leaves the last good preview running. Any failure after the host has accepted a deploy removes the preview with its data.
- GitHub starts no run for a pull request with merge conflicts, so its preview goes only with the deploy workflow's `reconcile` job, every six hours or on manual dispatch.
