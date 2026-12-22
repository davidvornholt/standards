---
name: declarative-infra
description: Use when changing hosted infrastructure, such as server NixOS configurations, OpenTofu, cloud resources, infrastructure secrets, deployments, or provider credentials, even when another repository owns them.
---

# Declarative infrastructure

## Ownership and mutation

Each host's infrastructure has exactly one home, where every change for that host goes: the `infra/` directory of the repository it serves, or a dedicated infrastructure repository.

Live state changes only through the home's main-branch automation, so production always matches a reviewed commit. Deploying or applying by hand is an emergency measure. If you do it, say so in your report.

## Changing existing infrastructure

Keep OpenTofu `moved` and `import` blocks in the repository after they apply, as the record of what happened. A migration or refactor is ready to merge only when its plan is a no-op.

Data-bearing resources carry `prevent_destroy`, so deleting one takes two changes: the first lifts the guard, the second destroys the resource.

## Validation

Before pushing, run `nix flake check`, build each host's toplevel, and check OpenTofu with `tofu fmt -check` and `tofu init -backend=false && tofu validate`.

## References

| Change | Reference |
| --- | --- |
| A new infrastructure home, host layout, PostgreSQL, Nix caching, private registry access, or host deployment | [Bootstrapping a host repo](references/bootstrap.md) |
| SOPS keys and recipients, CI secrets, or provider credentials | [SOPS keys and provider credentials](references/secrets.md) |
| Preview environments | [Pull request previews](references/pr-previews.md) |
| Releasing, rolling back, or hosting a first-party app's container images | [App releases](references/app-release.md) |
| Third-party container images | [Vendor image updates](references/vendor-images.md) |

Web hosts get pull request previews by default. Leaving them out takes a decision recorded in the host repository.
