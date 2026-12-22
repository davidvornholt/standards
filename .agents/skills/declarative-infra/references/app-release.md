# App releases

A first-party app releases from its own repository straight onto its host. The host repository declares the app as an app-release unit. The app repository's main-branch workflow builds the image and calls the synced action, which asks the host over SSH to run that digest. The host starts the new version beside the old one, switches traffic, and records the live digests. A release never changes the host repository or deploys NixOS, so never pin a first-party app's digest there.

The options in [`module.nix`](https://github.com/davidvornholt/standards/blob/main/nix/app-release/module.nix), `app-release help` on the host, and the header of the [action](https://github.com/davidvornholt/standards/blob/main/.github/actions/app-release/action.yml) document the interface.

## Host module

- Import `inputs.standards.nixosModules.app-release`, with `standards` pinned to a commit. It is the one module that hosts import instead of copying.
- A unit is the set of apps that one repository releases together. Give each unit its own SSH key, because sshd applies the first matching forced command.
- Keep the default `blue-green` strategy, for workers without ports too, with a `health.command`. Use `recreate` only when two versions can't run side by side, such as a container that others address by a stable name.
- Give a worker with long drains `retireWithoutWaiting` and its own unit, so its drain doesn't hold the lock for other apps.
- An app must exit 0 or 143 after SIGTERM. Any other status leaves its retired slot failed.
- Migrations run before the new version starts, while the old one still serves, so they must stay compatible with the version before them. A rollback needs the same, because it doesn't undo them.
- Give a unit with private images `imageDelivery = "ssh"`, so the host needs no [registry credential](bootstrap.md#private-registry-access).
- Add the unit's `refreshUnit` to the `restartUnits` of every SOPS secret its apps read. A worker that is still draining is skipped with a warning, so before you revoke an old credential, run `app-release refresh <unit>` after the drain and check that the worker restarted.
- A host deployment refreshes the apps whose definition it changes and fails when one doesn't become healthy. An app that was already down only causes a warning, because failing would also fail the rollback. So run `app-release check` after each deployment, which reports those apps.

## Release workflow

A push to main runs three jobs:

1. `gate` waits for the Standards push run of the exact `github.sha` and requires its `check` job to succeed.
2. `build` runs in parallel. It pushes the image under a commit tag with `provenance: false` and the label `org.opencontainers.image.revision=${{ github.sha }}`, which the host compares with the release token, and outputs the digest.
3. `release` needs both, runs only when the gated commit is `github.sha`, and calls the action with every app of the unit in `images`, including unchanged ones.

A `Roll back` workflow runs on `workflow_dispatch` with `command: rollback`, in the same concurrency group. Restrict its job and `release` to `github.repository == '<owner>/<repo>' && github.ref == 'refs/heads/main'`, so a fork that holds the age key never contacts the host. Copy both workflows from an app that has them, such as wordhold's `publish-container.yml` and `roll-back.yml`.

## Rollback

- A rollback switches every app of the unit to its previous digest. Running it again returns to the newer version.
- If the rollback succeeds but moving `:production` fails, don't rerun it. Point each tag at its `live-images` entry instead.
- When a unit with delivered images no longer has its previous image, revert the change on main and release that commit.

## First release

- A new unit, or an app added to one, starts from `<imageRepository>:production`, and the host deployment fails when that tag is missing. Before merging the host change, point the tag at the digest that is live today, or at an image built from a gated main commit.
- Apps with delivered images stay down until their first release, so run the release workflow right after the host deployment.
- Moving a running app onto app-release takes it down until its image is pulled and started.
- Merge the app repository's release workflow after the host change is deployed.
