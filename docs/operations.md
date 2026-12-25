# Operations

## Test an unpublished canonical change

Sync from a local standards checkout, and run its CLI instead of the one `sync-standards.lock` records, because GitHub doesn't have that commit:

```sh
STANDARDS_CLI_SOURCE=../standards bun standards sync --from ../standards
STANDARDS_CLI_SOURCE=../standards bun run check
```

The lock then describes content that may not exist upstream, so discard the result with `git restore -- sync-standards.lock <paths-touched-by-sync>`. After the canonical change is published, run a normal sync and commit that lock.

## AWS CodeBuild runners

Setting the Actions variable `CI_CODEBUILD_PROJECT` routes the compatible canonical jobs to that CodeBuild project; the variables are described in `.github/workflows/standards.yml`. Pull-request code runs on these runners, so use CodeBuild only in a repository whose sole maintainer and agents are trusted to edit workflows before merge. The project must:

- use an Ubuntu-based image such as `aws/codebuild/standard:8.0`;
- create a fresh build for each job and support Docker service containers;
- have no useful service-role permissions, project secrets, persistent local cache, or trusted network route;
- have concurrency and budget limits configured in AWS.

## Nix package

For NixOS hosts, each release tag's flake exposes `packages.<system>.standards-cli`, which is also `packages.<system>.default`, for `x86_64-linux` and `aarch64-linux`. It bundles `standards`, `bun`, and `bunx`. Install that package directly instead of building another Bun or CLI derivation.
