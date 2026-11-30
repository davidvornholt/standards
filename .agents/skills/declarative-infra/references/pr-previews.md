# Pull request previews

A same-repository PR labeled `pr-preview` gets `https://<pr>.pr.<domain>` with its own container, database, and virtual host, built from the host's flake and destroyed when the PR closes.

## Host layout

Previews run on a host dedicated to them or beside production on a shared host. Use a dedicated host when one is available, so previews don't run unreviewed code beside production and a preview deploy doesn't rebuild production. A dedicated host leaves out the rules that start with "On a shared host", which exist only to protect production.

## Convergence model

- Previews are the one exception to keeping desired state in git. Their only runtime state is the active preview set in host-local `/var/lib/<repo>/pr-previews/active.json`, a JSON array of `{ number, image, headSha, updatedAt }`, plus a `slot` where [identity](#isolation) uses one. Only the forced SSH command changes it, under an exclusive `flock`, and then runs `nixos-rebuild switch` on the host's flake. Each switch replays the whole set, so an interrupted deploy heals on the next one.
- The flake reads the file path from an environment variable with `builtins.getEnv`, defaults to an empty set, and passes the set through `specialArgs`. `nix flake check` therefore sees no previews. The host rebuild sets the variable and runs with `--impure`.
- The host's own system deploy therefore builds a system without previews, and its switch drops their virtual hosts. Hold a host lease across that deploy that preview calls wait for, and replay the active set under it before releasing it.

## Workflows

Previews come from the standards add-on `pr-preview`, which syncs `.github/workflows/pr-preview-build.yml`, `.github/workflows/pr-preview-deploy.yml`, `.github/actions/pr-preview-config`, and `.github/actions/pr-preview-ssh`. Every repository-specific value comes from [`.github/pr-preview.json`](#configuration), so never write or fork preview workflows in an app repository.

- Build (`pull_request`) runs for same-repository, non-draft PRs labeled `pr-preview` against the default branch, with `contents: read`, `packages: read`, and no secret. It builds the app image and any migration image with the registry layer cache read-only. When logging in to the registry fails, it warns and builds without the cache, so a registry outage only slows the build. It runs the repository's smoke hook and uploads a gzipped `docker image save` archive with metadata JSON. It doesn't run the quality gate, which would delay the preview by minutes. A preview may therefore run code that fails the gate, which is acceptable because it holds only [sample data and its own sign-in](#sign-in-and-sample-data). A newer event of the PR cancels its running build.
- When a PR stops qualifying for a preview, the build workflow's `teardown` job runs instead. It runs no code. Its run's `workflow_run` event starts the deploy workflow, which removes the preview.
- Deploy (`workflow_run`) holds the deploy key, so it checks out the default branch, never the head, and runs one job at a time per repository in request order (`queue: max`, never cancelled). It decides from live state, not from the event: it requires the run to come from the build workflow's path and finds the one same-repository PR whose head is the run's commit, on the run's head branch, through the run, the commit, or the branch, because several branches can point at one commit and GitHub lists neither a closed PR in `workflow_run.pull_requests` nor, once it is closed unmerged, under its commit. It ignores a run that a newer head or attempt replaced, and a cancelled build, because the event that cancelled it started the run that decides. It refuses to deploy a PR that changes any of the add-on's files against its merge base, because the build ran the PR's copy of them. A rerun of an older successful run of the current head deploys that head again, which is harmless. It decrypts the deploy key, checks its fingerprint and the pinned host key, and re-validates the [artifact](#transfer-artifacts). Right before it streams the archive to the [forced command](#forced-command), it checks the PR's state, label, and head again, because they can change while the artifact validates, and deploys nothing if the PR no longer qualifies or has a new head. A teardown checks the PR again at the same point and keeps the preview and its comment if the PR qualifies again, because removing the preview drops its database. Then it waits for the health path on the public URL and checks its `X-Robots-Tag`.
- A deploy that fails before or on the host leaves the host as it was, including an earlier preview of the PR. Only a preview the host accepted that then fails the public check is removed, by the same job.
- A failed or timed-out build, and a refused change to the add-on's files, never touch the host, so the last good preview stays. Removing it instead would race with newer runs and reruns of the same head.
- GitHub starts no `pull_request` run for a PR with merge conflicts, so a PR that stops qualifying while it has conflicts gets no teardown run. Every six hours, and on manual dispatch, the deploy workflow's `reconcile` job asks the host for its previews with the forced command `list`, checks each PR against the GitHub API, and destroys the preview of each PR that no longer qualifies or no longer exists, in the same queue.
- The `pr-preview` GitHub Environment is limited to the default branch and holds `SOPS_AGE_KEY`, an age key distinct from production's that decrypts only the SOPS file with the preview deploy key.
- On a shared host, set the repository variable `PR_PREVIEW_CONCURRENCY_GROUP` to the concurrency group of production's deploy jobs, which use `cancel-in-progress: false`. The host lock covers only preview calls, so this group is what keeps their switches from interleaving.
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
  "migrationImage": { "dockerfile": "apps/db/Dockerfile", "context": "." },
  "smoke": { "script": "scripts/pr-preview-smoke.sh", "postgres": true },
  "prepare": "scripts/pr-preview-prepare.sh"
}
```

- A preview's URL is `https://<pr>.<domain>`. `host.publicKey` is the host's SSH key without the host name, `deployKey.path` is the dotted key path in the SOPS file, and `label` is the OCI label set to `true` that the host requires on preview images. `cache` is the registry layer cache that production's image build writes. `target` is optional, and so are `migrationImage`, for an app whose migrations run from their own image, and `prepare`.
- The smoke hook runs as `bash <script>` from the repository root after both images are built and loaded. It gets `PR_PREVIEW_APP_IMAGE` and `PR_PREVIEW_MIGRATION_IMAGE`, which names the app image when there is no migration image, `PR_PREVIEW_URL`, `PR_PREVIEW_HEAD_SHA`, and `PR_PREVIEW_PULL_REQUEST`. With `smoke.postgres`, it also gets `PR_PREVIEW_DATABASE_URL` for an empty PostgreSQL 18 database on `127.0.0.1:5432`, which containers reach with `--network host`. It must run the migrations twice, because every redeploy runs them again, run the [sample-data seed](#sign-in-and-sample-data) twice if the app has one, and start the app as the host does and wait for its health check. Start it with `--user=<base-uid>:<base-gid>` and the host's read-only root, tmpfs mounts, capabilities, and security options, because the host overrides the image's user.
- The prepare hook runs as `bash <script>` before the images build, for a file the build needs, such as build information. It gets `PR_PREVIEW_URL`, `PR_PREVIEW_HEAD_SHA`, and `PR_PREVIEW_PULL_REQUEST`.

### Adopting the add-on

1. Move the repository's own preview smoke and build-preparation steps into the smoke and prepare hooks, and write `.github/pr-preview.json`.
2. Delete the repository's own preview workflows and jobs, including a `pull_request_target` or `repository_dispatch` teardown and any Actions event policy rule that only they needed. Do this before the sync, because the sync overwrites a file at an add-on path without asking, such as an older `pr-preview-build.yml`.
3. Raise `@davidvornholt/standards` to 0.48.0 or later, add `"addons": ["pr-preview"]` to `sync-standards.local.json`, and run `bun standards sync`.
4. Keep the `pr-preview` environment limited to the default branch, and add a `.github/actionlint.yaml` ignore for `queue` in `pr-preview-deploy.yml`, which actionlint 1.7.12 doesn't know.
5. Switch the host to the [forced command](#forced-command) below before the first preview deploys.

## Transfer artifacts

- An artifact is named `pr-preview-<pr>-<head-sha>-<run-attempt>` and holds `images.tar.gz`, at most 1.5 GiB and 2 GiB unpacked, and `metadata.json`, `{ version: 1, repository, pullRequest, headSha, images: { app, migration } }`, at most 64 KiB. The deploy accepts nothing else and stops reading at each limit.
- The archive may hold only `manifest.json`, `index.json`, `oci-layout`, `repositories`, and blobs under `blobs/sha256/`, each once. Every name that `manifest.json`, `index.json`, or `repositories` gives an image must be `pr-preview-app:build` or, when the default branch's configuration has a migration image, `pr-preview-migration:build`, so loading the archive can't retag another image.
- Preview archives share the Actions artifact quota with production, so stale ones can block production publication. The deploy deletes the archive it consumed once the preview answers, and every deploy run deletes the archives of closed PRs and superseded heads. The build never gets deletion rights. Unconsumed archives expire after one day, as a fallback for interrupted cleanup.

## Forced command

The only mutation channel is a key in root's `authorized_keys`:

```
command="/run/current-system/sw/bin/<repo>-pr-preview-deploy",restrict ssh-ed25519 ...
```

- Every operation must finish within the deploy workflow's SSH timeouts: 20 minutes for `deploy`, 10 for `destroy`, and 5 for `list`, inside jobs limited to 30 minutes. A timeout ends only the SSH client, and the host's command may outlive it. The job releases its concurrency group when it finishes, even while that command still runs, so the next preview operation then waits for the host lock and can time out in turn, and on a shared host a production deploy, which the lock doesn't cover, can switch beside it.
- `SSH_ORIGINAL_COMMAND` is exactly `deploy <pr-number> <app-image-id> <migration-image-id> <head-sha>`, `destroy <pr-number>`, or `list`, with PR numbers in `1..999999`, 40-hex SHAs, and image IDs as `sha256:<64-hex>`. A deploy's stdin is the gzipped `docker image save` archive that holds those images. Without a migration image, both IDs name the app image. Reject anything else, and an archive over 1.5 GiB or 2 GiB unpacked. Destroy and list read no stdin. List prints the PR numbers of this app's active previews, one per line, and nothing when there are none.
- The command ignores the names in the archive: it loads the archive, finds each image by its ID, requires it to carry the head SHA as `org.opencontainers.image.revision` and the repository's preview label, removes a loaded image whose ID differs, and runs each image under a local name built from its ID.
- Package it with `pkgs.writeShellApplication` in a module that asserts previews are enabled and at least one key is authorized.
- The rebuild evaluates the flake from the deployed system, so every store path the command reads later, such as the flake source, image manifest, and validator, must be in the command's own closure. Embed paths with their string context through `pkgs.replaceVars`, `pkgs.writeText`, or the package's `text`. Never `toString` a path first, or `nix gc` can delete it. `system.extraDependencies` is no substitute, because it can keep a different realization than the one the command names.
- Add a flake check that every store path the command names, including sourced helper packages, is in its closure.

A deploy runs these steps in order:

1. Take the lock.
2. On a shared host, verify that production's active slot tag names the exact digest in its [app-release](app-release.md) state, and that the running image is that image or content-equivalent under [app-release's comparison](https://github.com/davidvornholt/standards/blob/main/nix/app-release/src/app_release/podman.py). Read all three under the app's release lock, so a release can't change them between reads, and release the lock before the rebuild. Release state, not the flake, picks the production digest, so the rebuild never moves production.
3. Upsert the preview.
4. Run `switch`.
5. Run migrations, then the [sample-data seed](#sign-in-and-sample-data).
6. Restart the preview container.

Migrations run as a one-shot container under the preview's UID, against its own database over its PostgreSQL socket, with `--network=none`. On any failure, remove the preview from state, converge again, and drop its database. Destroy is idempotent: an unknown PR number succeeds.

## Isolation

Each preview gets, from the modules:

- A system user and group in a reserved UID/GID range, such as 200000 plus the preview's number or slot. The container runs as that identity with all capabilities dropped, `no-new-privileges`, CPU, memory, and pids caps, and a tmpfs `/tmp`.
- Its own database `<app>_pr_<number>`, peer-mapped only to that user, on the host PostgreSQL through its module's `databaseSystemUsers` or on [its own instance](#several-apps-on-one-host).
- An internal Podman network with a non-overlapping, host-reachable subnet and a fixed container address, so previews reach neither each other nor the internet. The [sign-in proxy](#sign-in-and-sample-data) is their only way out.
- A Caddy virtual host `<pr>.pr.<domain>` that proxies the container address directly and sends `X-Robots-Tag: noindex, nofollow, noarchive`. Never publish a host port: rootful Podman's internal bridge disables the forwarding it needs. Never restore forwarding or outbound access to make one work.
- A firewall rule, before any host-service allow rule, that rejects connections initiated from the whole reserved preview range, including their later packets, except those to the sign-in proxy. Without it, a preview can reach host listeners on its gateway and use host Caddy to reach another preview. Allow reply packets so host-originated Caddy and readiness traffic returns. An IPv4 rule leaves IPv6 open: the kernel still gives each container and its bridge IPv6 link-local addresses when the network has no IPv6 subnet, so a preview could reach the same listeners through the bridge's link-local address. Start each preview container with `--sysctl=net.ipv6.conf.all.disable_ipv6=1`, and keep a NixOS VM test in which a preview's request to a host listener at `http://[<bridge link-local address>%eth0]:<port>/` fails. Have the test first wait until `ip -6 addr show dev <bridge> scope link -tentative` lists that address, because the host drops packets to an address still in duplicate address detection, and a test that runs earlier passes even when the preview can reach the host.

Also:

- A preview's user and group IDs, subnet, gateway, container address, and any host port must stay the same for as long as the preview exists, so adding, updating, or removing one preview never restarts or readdresses another, and the IDs NixOS recorded never drift from what runs. Never derive them from a preview's position in the set. Derive them from the PR number when that can't collide, or give each state entry a `slot` from 0 to the preview capacity minus one: the first deploy takes the lowest free slot, every redeploy keeps it, and only destroy frees it. The state validator and the module's assertions reject a missing, out-of-range, or shared slot instead of deriving one. Add a flake check that adds and removes a preview and asserts that the others' unit store paths, IDs, and virtual hosts stay the same, and that two previews with the same identity fail evaluation.
- The preview UID overrides the image's user, so every non-secret runtime file and its directories must be readable and traversable by any unprivileged UID, which the [smoke hook](#configuration) checks.
- With Caddy's admin API `off`, set `services.caddy.enableReload = false`, or the reload fails an otherwise healthy activation. Changes then restart Caddy, which is the interruption [Deploy downtime](bootstrap.md#deploy-downtime) accepts.

## Several apps on one host

Several apps can share a dedicated host through one preview engine that each app configures.

- One host-wide state file holds every app's previews, and each entry also carries its `app`. Every lookup, uniqueness check, redeploy, and destroy keys on `app` and `number` together, because two apps can have open PRs with the same number.
- Slots are host-wide, so the [identity rules](#isolation) hold across apps and no two previews share a UID, subnet, or bridge.
- Previews share one memory pool: a parent slice with `MemoryMax` and a lower `MemoryHigh`, and a slice per preview with its own limit. Each app declares a memory request and a limit for its previews.
- Each preview runs its own PostgreSQL instance and socket inside its slice, so database work counts against the preview's limit. The instance runs as a second slot-derived UID from its own range, such as 201000 plus the slot.
- Before changing state, and under the lock, admit a new preview only while the active previews' memory requests plus the new one's fit the pool, a slot is free, and the filesystem that holds preview images and data has enough free disk. A redeploy keeps its slot and counts its memory request once, so only the disk check can refuse it. A refusal fails the deploy, leaves any running preview as it was, and names the previews that hold the pool.
- Each app keeps its own deploy key, whose forced command passes its app to the engine, such as `command="/run/current-system/sw/bin/pr-preview-deploy <app>",restrict`, so one app's key can't deploy or destroy another app's previews.

## Sign-in and sample data

A preview of an app with sign-in gets working sign-in and starts with sample data, so a reviewer can see the signed-in app. Don't add a preview-only auth bypass to the app instead.

- Sign-in goes through a preview-only OAuth app that the host's previews share. Register `https://pr.<domain>/<callback path>` for each app and turn on wildcard matching for each of these callback URLs in the OAuth app's settings. Without it, GitHub rejects the callback from `<pr>.pr.<domain>`. Keep the client ID in Nix and the secret in the host's SOPS file, rendered root-only into an env file that Podman reads before it drops to the preview UID. Never give a preview production's OAuth credentials, and assert that the preview client ID matches no production container's. Keep the app's allowed-account restriction.
- A preview at `<pr>.pr.<domain>` receives every cookie that production sets with a `Domain` attribute, so keep production's session cookies host-only.
- The preview's server finishes sign-in by calling the provider, for GitHub at `github.com` and `api.github.com`. Run a forward proxy on the host that accepts connections only from preview networks and allows only `CONNECT` to port 443 of those hosts, and point each preview's `HTTPS_PROXY` at it on the preview's gateway. Check that the server honors `HTTPS_PROXY`: Bun's `fetch` does, and Node's needs `NODE_USE_ENV_PROXY=1`.
- The proxy sees only the host name in `CONNECT`, and the preview chooses the TLS server name and the `Host` header inside the tunnel. A sign-in host served from an address that also serves other sites, such as the host's own Caddy or a CDN in front of it, therefore opens all of those sites to previews. Have the proxy resolve such a host to an address that serves only that site rather than through DNS: in Squid, a `hosts_file` entry that maps it to a loopback address such as `127.0.0.2`, where Caddy serves the same site a second time with `bind 127.0.0.2` and no other site. Caddy groups sites into servers by listen address, so the public listeners and the certificate stay as they are. Add a VM test that signs in through the proxy and checks that a tunnel to the sign-in host serves no other site when the TLS server name or only the `Host` header names one.
- The app ships a `db:seed:preview` package script in its image. It inserts synthetic sample data into a database without app data and changes nothing otherwise, so a redeploy keeps what a reviewer changed. Bun resolves it from the image's working directory, so it belongs in the `package.json` there.
- After migrations succeed, run `bun run --if-present db:seed:preview` with the migration container's identity and constraints. `--if-present` lets a branch that predates the script deploy with an empty database, because the app and infra changes land in either order and a missing preview blocks review more than an empty one. A script that exists and fails still fails the deploy. Never run the seed outside previews.

## Lifecycle

Destroy the preview when:

- The PR is closed or merged, loses the label, becomes a draft, or moves off the default branch, through the build workflow's teardown job or, for a PR without build runs, the scheduled reconcile.
- Post-deploy `curl --retry` against the public URL fails after the host accepted the deploy. The deploy then reports failure.

A daily timer removes preview images that no state entry names and no container uses. On a shared host, it also keeps the digests that production's release state names, the serving one and its rollback target, so cleanup never removes an image production may need.

A deploy, a failed build, and a refused change to the add-on's files create or update one PR comment with the URL or the failure. A hidden line in the comment records the head the host serves, so a failed build's comment says which head the preview still shows, or that there is none. A teardown updates an existing comment but never creates one, so cleanup for a PR that never requested a preview posts nothing. A deploy that never reached the host leaves the comment as it is. The workflow run still reports cleanup failures.

## DNS

A wildcard `*.pr.<domain>` record in the tofu stack points at the host. Never proxy it: Caddy must answer ACME challenges for each preview hostname.
