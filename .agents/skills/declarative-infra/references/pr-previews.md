# Pull request previews

A same-repository PR labeled `pr-preview` gets `https://<pr>.pr.<domain>` with its own container and virtual host, and its own database if the app has one, built from the host's flake and destroyed when the PR closes.

## Preview host

Previews run on a host that runs nothing else, so unreviewed code never runs beside production and a preview deploy never rebuilds production. One preview engine on that host serves every app with previews: [`infra/modules/pr-previews`](https://github.com/davidvornholt/personal-infra/tree/main/infra/modules/pr-previews) in davidvornholt/personal-infra, which prod-2 runs. Each app configures its previews in prod-2's [`infra/hosts/prod-2/previews.nix`](https://github.com/davidvornholt/personal-infra/blob/main/infra/hosts/prod-2/previews.nix).

## Convergence model

- Previews are the one exception to keeping desired state in git. Their only runtime state is the host-wide `/var/lib/personal-infra/pr-previews/active.json`, a JSON array of `{ app, number, slot, image, headSha, updatedAt }`, and `retiring.json` beside it, which keeps the [slot](#isolation) of a preview that is being removed until its runtime is gone. Only the engine's controller changes them, under an exclusive `flock`, and then runs `nixos-rebuild switch --profile-name pr-previews` on the host's flake, so the system profile stays the system that the host's own deploy activated. Each switch evaluates the whole set, but a deploy restarts only its own preview, so a preview whose runtime an interrupted operation left broken heals only when that operation is retried or a host-wide reconcile runs, as after every host deploy and boot.
- The flake reads the state file's path from `PR_PREVIEWS_FILE` with `builtins.getEnv`, defaults to an empty set, and passes the set to the modules through `specialArgs`. `nix flake check` therefore sees no previews. The controller sets the variable and rebuilds with `--impure`.
- The host's own system deploy therefore builds a system without previews. It holds a host lease that preview operations wait for, and replays the active set under it before releasing it. A boot replays the set too.
- Every lookup, uniqueness check, redeploy, and destroy keys on `app` and `number` together, because two apps can have open PRs with the same number.

## Workflows

Previews come from the standards add-on `pr-preview`, which syncs `.github/workflows/pr-preview-build.yml`, `.github/workflows/pr-preview-deploy.yml`, `.github/actions/pr-preview-config`, `.github/actions/pr-preview-ssh`, `.github/pr-preview-buildkit`, and `.github/pr-preview-smoke`. Every repository-specific value comes from [`.github/pr-preview.json`](#configuration), so never write or fork preview workflows in an app repository.

- Build (`pull_request`) runs for same-repository, non-draft PRs labeled `pr-preview` against the default branch, with `contents: read`, `packages: read`, and no secret. It builds the app image and any migration image with the registry layer cache read-only. When logging in to the registry fails, it warns and builds without the cache, so a registry outage only slows the build. It runs the repository's smoke hook and uploads a gzipped `docker image save` archive with metadata JSON. It doesn't run the quality gate, which would delay the preview by minutes. A preview may therefore run code that fails the gate, which is acceptable because it holds only [sample data and its own sign-in](#sign-in-and-sample-data). A newer event of the PR cancels its running build.
- The build pulls BuildKit by the digest in `.github/pr-preview-buildkit/Dockerfile`, first from Google's Docker Hub mirror and then from Docker Hub, so an outage of either doesn't stop the preview. Dependabot in the standards repository raises that pin, and a sync carries it to the consumers.
- When a PR stops qualifying for a preview, the build workflow's `teardown` job runs instead. It runs no code. Its run's `workflow_run` event starts the deploy workflow, which removes the preview.
- Deploy (`workflow_run`) holds the deploy key, so it checks out the default branch, never the head, and runs one job at a time per repository in request order (`queue: max`, never cancelled). It decides from live state, not from the event: it requires the run to come from the build workflow's path and finds the one same-repository PR whose head is the run's commit, on the run's head branch, through the run, the commit, or the branch, because several branches can point at one commit and GitHub lists neither a closed PR in `workflow_run.pull_requests` nor, once it is closed unmerged, under its commit. It ignores a run that a newer head or attempt replaced, and a cancelled build, because the event that cancelled it started the run that decides. It refuses to deploy a PR that changes any of the add-on's files against its merge base, because the build ran the PR's copy of them. A rerun of an older successful run of the current head deploys that head again, which is harmless. It decrypts the deploy key, checks its fingerprint and the pinned host key, and re-validates the [artifact](#transfer-artifacts). Right before it streams the archive to the [forced command](#forced-command), it checks the PR's state, label, and head again, because they can change while the artifact validates, and deploys nothing if the PR no longer qualifies or has a new head. A teardown checks the PR again at the same point and keeps the preview and its comment if the PR qualifies again, because removing the preview deletes its data. Then it waits for the health path on the public URL and checks its `X-Robots-Tag`.
- A deploy that fails before it reaches the host leaves the host as it was, including an earlier preview of the PR. What a failure on the host leaves is under [Forced command](#forced-command). When the host accepted the deploy but the preview then fails the public check, the same job removes it.
- A failed or timed-out build, and a refused change to the add-on's files, never touch the host, so the last good preview stays. Removing it instead would race with newer runs and reruns of the same head.
- GitHub starts no `pull_request` run for a PR with merge conflicts, so a PR that stops qualifying while it has conflicts gets no teardown run. Every six hours, and on manual dispatch, the deploy workflow's `reconcile` job asks the host for its previews with the forced command `list`, checks each PR against the GitHub API, and destroys the preview of each PR that no longer qualifies or no longer exists, in the same queue.
- The `pr-preview` GitHub Environment is limited to the default branch and holds `SOPS_AGE_KEY`, an age key distinct from production's that decrypts only the SOPS file with the preview deploy key.
- The build neither caches the Buildx binary nor uploads build records, so it writes no Actions cache or artifact besides the preview archive.
- With `CI_CODEBUILD_PROJECT` set, the build runs on CodeBuild with the size in `CI_CODEBUILD_PR_PREVIEW_SIZE`, `large` by default, so a host on another architecture can build natively, and the other jobs run on `small`.

### Trust model

- Anyone who can push a branch to the repository is a trusted writer: the build runs their code with the workflow token, and its `permissions` block limits that token but isn't a boundary against them, because their branch can also change the workflow.
- What protects the deploy key is the `pr-preview` environment, which only default-branch runs can use, so no PR code runs in a job that can decrypt the key.
- The deploy trusts nothing from the build except the artifact it validates, and the host checks the archive again. Neither trusts the image names inside the archive.

## Configuration

`.github/pr-preview.json` is repository-owned and holds exactly one JSON document, and the add-on's action rejects unknown keys and any value outside its narrow pattern:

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

- A preview's URL is `https://<pr>.<domain>`. `host.publicKey` is the host's SSH key without the host name, `deployKey.path` is the dotted key path in the SOPS file, and `label` is the OCI label set to `true` that the host requires on preview images. `cache` is the registry layer cache that production's image build writes. `target` is optional, and so is `prepare`. The optional `migrationImage`, with the same fields as `image`, builds the migrations into their own image, but the engine runs migrations in the app image and refuses a deploy with a separate one, so leave it out.
- The smoke hook runs as `bash <script>` from the repository root after both images are built and loaded. It gets `PR_PREVIEW_APP_IMAGE` and `PR_PREVIEW_MIGRATION_IMAGE`, which names the app image when there is no migration image, `PR_PREVIEW_URL`, `PR_PREVIEW_HEALTH_PATH`, `PR_PREVIEW_HEAD_SHA`, and `PR_PREVIEW_PULL_REQUEST`. For an app with a database, it runs the migrations twice, because every redeploy runs them again, and the [sample-data seed](#sign-in-and-sample-data) twice if the app has one. Every hook starts the app as the host does and waits for its health check.
- With `smoke.postgres`, the build starts a PostgreSQL 18 database set up like a preview's on the host: its own server without a network, with the host's settings and timeouts, an owner role `pr_preview_0` that owns its database and can't create roles, and the NOLOGIN roles in `smoke.extraRoles`, which must match the app's `database.extraRoles` in `previews.nix`. The hook gets the server's socket directory as `PR_PREVIEW_DATABASE_SOCKET` and the owner's passwordless socket URL as `PR_PREVIEW_DATABASE_URL`, the form the host gives the app as `DATABASE_URL`. Only the group 200000 may use the socket, so a container reaches it as the preview UID with the directory mounted at the same path. There is no superuser URL, so a hook never creates roles, databases, or timeouts itself.
- The add-on's `.github/pr-preview-smoke/lib.sh` runs the images the way the engine's [`default.nix`](https://github.com/davidvornholt/personal-infra/blob/main/infra/modules/pr-previews/default.nix) does, with the preview UID, read-only root, tmpfs, capabilities, per-container limits, and no network for migrations, and the database when there is one. Unlike the host, it gives the app a route to the internet and doesn't count the database against the app's memory limit. When the engine changes them, change the library, not the hooks. A hook sources it and adds what is specific to the app, from its entry in [`previews.nix`](https://github.com/davidvornholt/personal-infra/blob/main/infra/hosts/prod-2/previews.nix):

  ```bash
  #!/usr/bin/env bash
  set -euo pipefail
  source .github/pr-preview-smoke/lib.sh

  # The app's database.migrate and migrationEnvironment.
  pr_preview_migrate_and_seed --env=APP_TIME_ZONE=Europe/Berlin -- bun run db:migrate:deploy
  # The app's memory limit and environment, with inert values for its secrets.
  pr_preview_start_app 768m \
    --env=APP_URL="$PR_PREVIEW_URL" \
    --env=AUTH_SECRET=0000000000000000000000000000000000000000000000000000000000000000
  pr_preview_wait_healthy
  test "$(jq -r .status <<<"$pr_preview_health_response")" = ok
  ```

  `pr_preview_one_shot <seconds> [options] -- <command>` runs any other command the way the host runs migrations, and `$pr_preview_app_url` is the started app's loopback URL for further checks. Sourcing the library sets an EXIT trap that removes its containers.
- The prepare hook runs as `bash <script>` before the images build, for a file the build needs, such as build information. It gets `PR_PREVIEW_URL`, `PR_PREVIEW_HEAD_SHA`, and `PR_PREVIEW_PULL_REQUEST`.

### Adopting the add-on

1. Move the repository's own preview smoke and build-preparation steps into the smoke and prepare hooks, and write `.github/pr-preview.json`.
2. Delete the repository's own preview workflows and jobs, including a `pull_request_target` or `repository_dispatch` teardown and any Actions event policy rule that only they needed. Do this before the sync, because the sync overwrites a file at an add-on path without asking, such as an older `pr-preview-build.yml`.
3. Raise `@davidvornholt/standards` to 0.49.0 or later, add `"addons": ["pr-preview"]` to `sync-standards.local.json`, and run `bun standards sync`.
4. Keep the `pr-preview` environment limited to the default branch, and add a `.github/actionlint.yaml` ignore for `queue` in `pr-preview-deploy.yml`, which actionlint 1.7.12 doesn't know.
5. Add the app to `previews.nix` with its deploy key, and deploy the host before the first preview deploys.

## Transfer artifacts

- An artifact is named `pr-preview-<pr>-<head-sha>-<run-attempt>` and holds `images.tar.gz`, at most 1.5 GiB and 2 GiB unpacked, and `metadata.json`, `{ version: 1, repository, pullRequest, headSha, images: { app, migration } }`, at most 64 KiB. The deploy accepts nothing else and stops reading at each limit.
- The archive may hold only `manifest.json`, `index.json`, `oci-layout`, `repositories`, and blobs under `blobs/sha256/`, each once. Every name that `manifest.json`, `index.json`, or `repositories` gives an image must be `pr-preview-app:build` or, when the default branch's configuration has a migration image, `pr-preview-migration:build`, so loading the archive can't retag another image.
- Preview archives share the Actions artifact quota with production, so stale ones can block production publication. The deploy deletes the archive it consumed once the preview answers, and every run that deploys or removes a preview deletes the archives of closed PRs and superseded heads. The build never gets deletion rights. Unconsumed archives expire after one day, as a fallback for interrupted cleanup.

## Forced command

The only mutation channel is one key per app in root's `authorized_keys`, whose forced command acts only on that app's previews:

```
command="/run/current-system/sw/bin/<app>-pr-preview-control",restrict ssh-ed25519 ...
```

- Every operation must finish within the deploy workflow's SSH timeouts: 20 minutes for `deploy`, 10 for `destroy`, and 5 for `list`, inside jobs limited to 30 minutes. The command runs in its own transient systemd unit, which its wrapper stops when the SSH session ends, so after a timeout or a dropped connection the outcome on the host is unknown until the next operation for that PR or a reconcile settles it.
- `SSH_ORIGINAL_COMMAND` is exactly `deploy <pr-number> <app-image-id> <migration-image-id> <head-sha>`, `destroy <pr-number>`, or `list`, with PR numbers in `1..999999`, 40-hex SHAs, and image IDs as `sha256:<64-hex>`. A deploy's stdin is the gzipped `docker image save` archive that holds those images. Without a migration image, both IDs name the app image. Reject anything else, and an archive over 1.5 GiB or 2 GiB unpacked. Destroy and list read no stdin. List prints the PR numbers of this app's active previews, one per line, and nothing when there are none.
- The command ignores the names in the archive: it copies only the image with the requested ID out of the archive with `skopeo`, because `podman load` would also apply every name the archive holds and could move a name another preview runs under. It requires the image to carry the head SHA as `org.opencontainers.image.revision` and the app's preview label, and names it `localhost/pr-preview/<app>:<id>`.

A deploy runs these steps in order:

1. Take the lock. A request that waited for it may have started before a deploy replaced the system, so hand it to the current system's controller, because a rebuild from the old flake would undo that deploy.
2. [Admit](#capacity) the preview, then receive the archive and import the image.
3. Write the preview's state entry.
4. Run `switch`.
5. For an app with a database, run migrations, then the [sample-data seed](#sign-in-and-sample-data).
6. Restart the preview's units and check its health through the host's own Caddy.

Migrations and then the seed each run in their own one-shot `podman run --rm` container with the same identity and constraints: the preview's UID, the preview's own database over its PostgreSQL socket, and `--network=none`. A refusal at admission, or of the archive or its image, leaves the host as it was, including an earlier preview of the PR. Once the new state entry is written, any failure starts the removal of the PR's preview and its data, also on a redeploy of a preview that was running. When the switch of that removal fails too, the preview's data and slot remain until a retry of the operation or a host-wide reconcile finishes the removal. Destroy is idempotent: an unknown PR number succeeds.

## Isolation

Each preview has a slot, from 0 to the host's preview capacity minus one, which decides its identity, and gets from the engine:

- A system user and group with the ID 200000 plus the slot. The container runs as that identity with all capabilities dropped, `no-new-privileges`, CPU, memory, and pids caps, a read-only root, and a tmpfs `/tmp`.
- For an app with a database, its own PostgreSQL instance and socket inside its [slice](#capacity), so database work counts against the preview's limit. The instance runs as a second slot-derived UID, 201000 plus the slot, and only the preview's user can connect, through the socket.
- A Podman network on the bridge `prv-<slot>` with the subnet `10.90.<slot>.0/24`, `isolate=strict`, no default route, no DNS, and a fixed container address, so previews reach neither each other nor the internet. The [sign-in proxy](#sign-in-and-sample-data) is their only way out.
- A Caddy virtual host `<pr>.pr.<domain>` that proxies the container address directly and sends `X-Robots-Tag: noindex, nofollow, noarchive`. Never publish a host port.
- A firewall table of its own that drops every connection a preview bridge opens to the host, including the later packets of an established one, except those to the sign-in proxy, whatever another table accepts. Without it, a preview can reach host listeners on its gateway and use host Caddy to reach another preview. Reply packets pass, so host-originated Caddy and readiness traffic returns. Also start each preview container with `--sysctl=net.ipv6.conf.all.disable_ipv6=1`, because the kernel gives each container and its bridge IPv6 link-local addresses even when the network has no IPv6 subnet.

Also:

- The first deploy takes the lowest free slot, every redeploy keeps it, and only a finished destroy frees it, so a preview's user and group IDs, bridge, subnet, and address stay the same for as long as it exists, and the IDs NixOS recorded never drift from what runs. Never derive them from a preview's position in the set. The state validator and the module's assertions reject a missing, out-of-range, or shared slot instead of deriving one. A switch never restarts or stops a preview's units, and the controller restarts only the preview it converges, so adding, updating, or removing one preview leaves the others running.
- The preview UID overrides the image's user, so every non-secret runtime file and its directories must be readable and traversable by any unprivileged UID, which the [smoke hook](#configuration) checks.

## Capacity

- Previews share one memory pool: a parent slice with `MemoryMax` and a lower `MemoryHigh`, and a slice per preview with the app's memory limit. Each app declares a memory request and a limit for its previews.
- Before changing state, and under the lock, admit a new preview only while the memory requests of the active and retiring previews plus the new one's fit the pool and a slot is free. Admit every deploy only while the filesystem that holds preview images and data keeps its free-space floor plus room for the archive and its image. A redeploy keeps its slot and counts its memory request once, so only the disk check can refuse it. A refusal fails the deploy and leaves any running preview as it was. A memory refusal names the previews that hold the pool.

## Sign-in and sample data

A preview of an app with sign-in gets working sign-in and starts with sample data, so a reviewer can see the signed-in app. Don't add a preview-only auth bypass to the app instead.

- Sign-in goes through a preview-only OAuth app that the host's previews share. Register `https://pr.<domain>/<callback path>` for each app and turn on wildcard matching for each of these callback URLs in the OAuth app's settings. Without it, GitHub rejects the callback from `<pr>.pr.<domain>`. Keep the client ID in Nix and the secret in the host's SOPS file, rendered root-only into an env file that Podman reads before it drops to the preview UID. Never give a preview production's OAuth credentials. Keep the app's allowed-account restriction.
- A preview at `<pr>.pr.<domain>` receives every cookie that production sets with a `Domain` attribute, so keep production's session cookies host-only.
- The preview's server finishes sign-in by calling the provider, for GitHub at `github.com` and `api.github.com`. A forward proxy on the host accepts connections only from preview networks and allows only `CONNECT` to port 443 of those hosts, and each preview's `HTTPS_PROXY` points at it on the preview's gateway. Check that the server honors `HTTPS_PROXY`: Bun's `fetch` does, and Node's needs `NODE_USE_ENV_PROXY=1`.
- The proxy sees only the host name in `CONNECT`, and the preview chooses the TLS server name and the `Host` header inside the tunnel. So allow only a sign-in host whose addresses serve no other site, as GitHub's do, and never one behind the host's own Caddy or a shared CDN, which would open all of their sites to previews.
- The app ships a `db:seed:preview` package script in its image. It inserts synthetic sample data into a database without app data and changes nothing otherwise, so a redeploy keeps what a reviewer changed. Bun resolves it from the image's working directory, so it belongs in the `package.json` there.
- After migrations succeed, run `bun run --if-present db:seed:preview` with the migration container's identity and constraints. `--if-present` lets a branch that predates the script deploy with an empty database, because the app and infra changes land in either order and a missing preview blocks review more than an empty one. A script that exists and fails still fails the deploy. Never run the seed outside previews.

## Lifecycle

Destroy the preview when:

- The PR is closed or merged, loses the label, becomes a draft, or moves off the default branch, through the build workflow's teardown job or, for a PR without build runs, the scheduled reconcile.
- Post-deploy `curl --retry` against the public URL fails after the host accepted the deploy. The deploy then reports failure.

A daily timer removes preview images that no state entry names and no container uses.

A deploy, a failed build, and a refused change to the add-on's files create or update one PR comment with the URL or the failure. A failed build's comment says that any running preview keeps its last good build. A teardown updates an existing comment but never creates one, so cleanup for a PR that never requested a preview posts nothing. A deploy that never reached the host leaves the comment as it is. The workflow run still reports cleanup failures.

## DNS

A wildcard `*.pr.<domain>` record in the domain's tofu stack points at the host. Never proxy it: Caddy must answer ACME challenges for each preview hostname.
