# Adopt the standards

Run `init` once per repository. Later updates use `bun standards sync`, or `bash .agents/skills/standards-sync/scripts/standards.sh sync` in a core repository, or the weekly sync pull request.

## What each part needs

- With `"autoSync": false`, either payload runs `init`, `sync`, and `check` locally without secrets, a broker GitHub App, or a GitHub repository. Once the repository has an `origin` remote, `check` compares its live GitHub settings.
- With `"autoSync": false`, a repository may go without `secrets/ci.yaml`, and its Dependabot pull requests then stay manual. Otherwise, and whenever `secrets/ci.yaml` exists, `check` on either payload requires that encrypted file to hold a broker GitHub App and `secrets/ci.example.yaml` to mirror its keys with placeholders.
- The weekly sync pull request and auto-merge need a GitHub repository, a CI age key in the `SOPS_AGE_KEY` Actions secret, and a private broker GitHub App owned by the repository's owner. A private App can be installed only on the account that owns it, so outside David's accounts, create your own after `init` with `bun standards creds login github --name <name>`, or `bash .agents/skills/standards-sync/scripts/standards.sh creds login github --name <name>` in a core repository (add `--org <org>` for an organization). GitHub App names are unique across GitHub and the default, `standards-broker`, is taken, so pass a name of your own.
- Everything else that refers to infrastructure, such as CodeBuild runners, Cloudflare credentials, and the screenshot bucket, is used only after you configure it. Without `CI_CODEBUILD_PROJECT`, the workflows run on `ubuntu-latest`.

Synced files follow `main` of davidvornholt/standards, which changes often. To pin them, set `"ref"` in `sync-standards.local.json` to a branch or tag of the upstream repository or a commit on one, such as the release tag `"v0.39.1"`, and raise it when you want an update.

## New repository

```sh
bunx @davidvornholt/standards init
bun install
```

Then [connect CI and GitHub](#connect-ci-and-github).

## Repository outside Bun

A repository that isn't a Bun workspace, such as a Rust, Nix, or Python project, takes the core payload: `AGENTS.md`, the language-neutral skills, the weekly sync, and the CI workflow and GitHub settings that gate its pull requests. First move the project-specific content of `AGENTS.md` and `CLAUDE.md` below a `## Project-specific rules` heading at the end of `AGENTS.md`, and delete `CLAUDE.md`. Then run the CLI with `bunx`, which needs Bun installed but not a Bun workspace:

```sh
echo '{ "payload": "core" }' > sync-standards.local.json
bunx @davidvornholt/standards init
```

Commit `sync-standards.lock`, `sync-standards.local.json`, and the seeded `.github/settings.local.json` and `secrets/ci.example.yaml`. From then on, run the CLI as `bash .agents/skills/standards-sync/scripts/standards.sh`, which runs the commit `sync-standards.lock` records, as the Standards workflow does. Require the repository's own CI checks in `.github/settings.local.json` rulesets, then, with admin-authenticated `gh`, run `bash .agents/skills/standards-sync/scripts/standards.sh github --apply`. The canonical settings protect the default branch, so every change lands through a pull request that passes `check`.

When the repository holds TypeScript that isn't a Bun workspace, add `"addons": ["bun-lint"]` to `sync-standards.local.json` and sync to get the shared settings of `bun lint` and `bun fmt`. If that sync doesn't know the add-on, the repository's last sync is older than it: sync once without the add-on first. The settings also load the repository's own rules, so copy [`template/lint-rules/repository.js`](../template/lint-rules/repository.js) to `lint-rules/repository.js`.

For the weekly sync pull request, the repository needs a CI age key and an encrypted `secrets/ci.yaml`. The core payload ships no `justfile` or secrets recipes, so create them with `age`, `sops`, and `gh` signed in with admin access to the repository, which `gh secret set` needs:

```sh
export SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt
mkdir -p ~/.config/sops/age
[ -f "$SOPS_AGE_KEY_FILE" ] || age-keygen -o "$SOPS_AGE_KEY_FILE"
(
set -eu
[ ! -e .sops.yaml ] && [ ! -e secrets/ci.yaml ] || { echo '.sops.yaml or secrets/ci.yaml already exists' >&2; exit 1; }
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
age-keygen -o "$d/ci.key"
grep AGE-SECRET-KEY "$d/ci.key" | gh secret set SOPS_AGE_KEY
mkdir -p secrets
cat > .sops.yaml <<EOF
creation_rules:
  - path_regex: secrets/ci\.yaml$
    key_groups:
      - age:
          - &personal $(age-keygen -y "$SOPS_AGE_KEY_FILE")
          # GitHub Actions CI recipient (private key: SOPS_AGE_KEY Actions secret).
          - &ci $(age-keygen -y "$d/ci.key")
EOF
printf 'ci: {}\n' | sops encrypt --filename-override secrets/ci.yaml --output secrets/ci.yaml /dev/stdin
)
```

`SOPS_AGE_KEY_FILE` tells `sops` where the personal key is, because on macOS it looks elsewhere by default. Export it again in each later shell that runs `sops` or `creds`. The block stops without changing anything when `.sops.yaml` or `secrets/ci.yaml` already exists. In that case, create a key as the block does, add its public key to the existing `secrets/ci.yaml` rule, run `sops updatekeys secrets/ci.yaml`, and pipe the new private key into `gh secret set SOPS_AGE_KEY`.

Rename `&personal` to identify the person and machine, as [Secrets bootstrap](../.agents/skills/declarative-infra/references/secrets.md#identities-and-recipients) describes, and commit `.sops.yaml` and `secrets/ci.yaml`. Then do step 2 of [Connect CI and GitHub](#connect-ci-and-github), running `bash .agents/skills/standards-sync/scripts/standards.sh` in place of `bun standards`, and run `bash .agents/skills/standards-sync/scripts/standards.sh check`.

## Existing repository

`init` keeps project-owned files, but it replaces synced files and regenerates generated files without asking. Move project-specific content out of synced paths first:

| Existing path | Move its project-specific content to |
| --- | --- |
| `AGENTS.md`, `CLAUDE.md` | Below a `## Project-specific rules` heading at the end of `AGENTS.md`, then delete `CLAUDE.md` |
| `justfile`, `secrets.just` | `local.just` |
| `bunfig.toml` | Below a `# Project-specific settings` line at the end of `bunfig.toml`, without tables that the synced part defines |
| `.github/dependabot.yml` | Below a `# Project-specific updates` line, indented two spaces, at the end of `.github/dependabot.yml`, without the root `bun` and `github-actions` blocks |
| `.claude/skills/<name>` | `.agents/skills/<name>` |

```sh
bunx @davidvornholt/standards init
```

Commit `sync-standards.lock`; it is the drift baseline. `init` keeps an existing `package.json`, so copy the scripts from [`template/package.json`](../template/package.json) into it. Then run `bun standards check` and fix what it reports. The files in [`template/`](../template) also show the rest of the expected project-owned wiring, such as the `turbo.json` lint tasks, and the `transit` task that makes a package's tests rerun when a workspace package it uses changes.

Declare an environment variable in the `env` of each `turbo.json` task whose output depends on it, so Turbo does not reuse a result cached with a different value.

## Connect CI and GitHub

1. Create the repository's CI age key and its `SOPS_AGE_KEY` Actions secret as described in [Secrets bootstrap](../.agents/skills/declarative-infra/references/secrets.md).
2. Install the repository owner's broker GitHub App on the repository, after creating it as [What each part needs](#what-each-part-needs) describes if the owner has none, then provision it with `bun standards creds add github --dest ci:ci.broker_app`. Automatic sync and Standards auto-merge need it; see [GitHub settings, automatic sync, and auto-merge](../.agents/skills/standards-sync/references/github.md).
3. With admin-authenticated `gh`, run `bun standards github --apply`, then `bun standards github --check`.
4. Run `bun run check`.

## Share test results between pull requests

The Standards workflow can keep Turbo's task results in a private Cloudflare R2 bucket, which the runs of all pull requests read and write. A run then skips each task that a run of any pull request already finished with the same inputs. Without a bucket, every run runs every task. Runs on main and runs for Dependabot and forks don't use the bucket, because its results come from code that nobody has merged.

1. Create one bucket per repository with OpenTofu in the repository's infrastructure home, with a lifecycle rule that deletes objects after 14 days.
2. Create an age key that decrypts only the bucket's access key, in a new temporary directory outside the checkout. Add its public key and your own to a `.sops.yaml` rule for `secrets/test-results-ci.yaml`.

   ```sh
   dir=$(mktemp -d)
   age-keygen -pq=false -o "$dir/key"
   age-keygen -y "$dir/key"
   grep AGE-SECRET-KEY "$dir/key" | gh secret set SOPS_AGE_KEY_TEST_RESULTS
   ```

3. Mint an access key that reaches only this bucket, then delete the temporary directory and commit the secret file with its `secrets/test-results-ci.example.yaml`.

   ```sh
   printf 'ci: {}\n' | tee secrets/test-results-ci.example.yaml > secrets/test-results-ci.yaml
   sops encrypt -i secrets/test-results-ci.yaml
   bun standards creds add cloudflare --account <id> --dest test-results-ci:ci.test_results --bucket <bucket> --s3 --permissions "Workers R2 Storage Bucket Item Write"
   ```

   Add `--jurisdiction eu` for a bucket in the EU jurisdiction.
4. Once the bucket exists, turn it on: `gh variable set CI_TEST_RESULTS_URL --body https://<account>.r2.cloudflarestorage.com/<bucket>`. A bucket in the EU jurisdiction uses `<account>.eu.r2.cloudflarestorage.com`.

The step "Start the test result store" of the quality job says whether the run uses the bucket, and the job's summary lists which tasks it restored.

If a dependency or a leaked key may have changed the results, rotate the access key and empty the bucket.

## Windows

`.claude/skills` is a symlink to `../.agents/skills`. Set `core.symlinks=true` before cloning and enable Developer Mode or use an elevated shell, or work in WSL. A checkout that turns the link into a text file fails the drift check.
