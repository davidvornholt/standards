# Bootstrapping a host repo

Bootstrap only when a host or zone has no infrastructure home yet. Connecting an app to an existing server takes only an app module and an [app-release](app-release.md) unit in that host's home. Before laying anything out, inspect the existing infrastructure and keep what works.

[davidvornholt/personal-infra](https://github.com/davidvornholt/personal-infra) follows the decisions below. Copy what you need from it and adapt it. Don't create infrastructure flakes or modules that several repositories depend on: the app-release module is the only shared one.

A dedicated infrastructure repository takes the core payload, set up as [Repository outside Bun](https://github.com/davidvornholt/standards/blob/main/docs/adoption.md#repository-outside-bun) describes. That payload has no Dependabot configuration, so write one with the Nix and OpenTofu updates.

## Layout

```
infra/
  flake.nix
  modules/
    base.nix            # server profile baseline
    apps/               # one module per service, <repo>.apps.<name>, each with enable
  hosts/<name>/
    configuration.nix   # composition and profile parameters, no app logic
    hardware-configuration.nix
    disko.nix
    secrets.yaml        # SOPS-encrypted
  opentofu/<stack>/     # root stacks
.sops.yaml
```

## Host names

- Name each host `<env>-<index>`, such as `prod-1`, even when there is only one, so a replacement is `prod-2` beside it rather than a rename. Use that name for `nixosConfigurations`, `deploy.nodes`, the folder in `hosts/`, and `networking.hostName`.
- Manage a DNS record `<name>.<primary domain>` for the machine and deploy to it. Don't add a stable alias such as `server.<domain>`, because product domains are the names that move to the new host.

## Flake

- Inputs are `nixpkgs` on a NixOS release branch, `deploy-rs`, `disko`, `sops-nix`, `treefmt-nix`, and `standards` pinned to a commit. Every other input follows `nixpkgs`.
- `checks` holds the treefmt check, each host's toplevel, and deploy-rs's own checks.
- Third-party images come from the [vendor image manifest](vendor-images.md), which modules read and validate during evaluation, so `nix flake check` checks what deploys.

## Server profile

- Root's authorized keys are only the CI deploy keys. People log in as an admin user.
- The firewall opens TCP 22, 80, and 443, and only Caddy publishes services. Record any further port as a decision in the host repository.
- Containers run on Podman. A daily `podman image prune --all` removes images built more than a week ago. A host with [delivered images](app-release.md#host-module) leaves it out, because the app-release module brings a prune that keeps the images a rollback needs.
- PostgreSQL runs on the host and is reachable only locally. Each app's database belongs to the role of the same name, and the app's system user authenticates as that role over the socket by peer authentication, without a password. An hourly dump goes to a directory that `postgres` owns.
- A GitHub Actions runner needs `programs.nix-ld` with its variables in the runner's environment, because prebuilt actions need a dynamic loader.

A host decrypts its `secrets.yaml` with its SSH host key. Add the output of `ssh-to-age < /etc/ssh/ssh_host_ed25519_key.pub` to that file's creation rule, and [re-encrypt it](secrets.md).

## OpenTofu root stacks

- Each stack is one directory with its own state and inline resources, without shared child modules.
- Declare `backend "s3" {}` and providers empty, because the workflow injects their configuration and credentials. Non-secret identifiers, such as zone IDs, are plain `locals`.
- DNS records default to `ttl = 1` and `proxied = false`.

## Nix binary cache

A repository whose CI builds and deploys NixOS closures uses a private, signed binary cache, on Cloudflare R2 when it already has a Cloudflare stack.

- The bucket is a data-bearing resource of the host's home, declared before a workflow uses it. It is never publicly readable, which for R2 means no `r2.dev` hostname and no custom domain, and CI verifies that.
- Validation holds the write credential and the signing key, and signs and uploads the closure of every check. A failed upload fails validation. Deployment holds only a read credential, waits for validation of its exact commit, and downloads that closure instead of rebuilding.

## Private registry access

A host never pulls private images and holds no registry credential. Outside Actions, GHCR accepts only a classic personal access token, which reads every private package its owner can read. App-release units use `imageDelivery = "ssh"` instead, and [previews](pr-previews.md) stream their archives.

For public images, every pull names an authentication file that contains exactly `{"auths":{}}`, through `--authfile`, `REGISTRY_AUTH_FILE`, or app-release's `registryAuthFile`, so Podman never falls back to credentials it finds on the host.

## Install and deploy

- Install with nixos-anywhere, or a NixOS installer and `disko`. Capture `hardware-configuration.nix` from the target, and add its host key to the secrets before the first deployment.
- A main-branch workflow deploys each host whose closure changed with deploy-rs and applies OpenTofu after its plan. Only CI holds the deploy key. Pull request workflows only validate, with read-only credentials.
- deploy-rs rolls back inside its SSH session, and the rollback dies when deploy-rs disconnects, which can leave a host half switched. So after a failed deployment, the workflow waits for deploy-rs on the host to exit, points the system profile back at the previous system if needed, and activates it in a `systemd-run` unit, which outlives the session.
- After a successful one, it runs `app-release check`, whose failure fails the job without a restore.
- Require the infrastructure checks in a `.github/settings.local.json` ruleset.
- Short interruptions from a container or Caddy restart are accepted. A host that can't accept them records that decision and its wiring.
