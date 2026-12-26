# GitHub settings, automatic sync, and auto-merge

## Repository settings

Repository settings, rulesets, and labels are declared in `.github/settings.json` and the project's `.github/settings.local.json`. Change the declarations, never the GitHub UI: the required `check` job compares the live repository with them and fails on drift.

Run `bun standards github --apply` with admin authentication from the branch that changes the declarations, before it merges, because that pull request's own `check` already compares the live repository with them.

CI can't see who may bypass a ruleset, so it fails on a declared bypass list that isn't empty. Verify such a list with an admin-authenticated local `--check`. Declare `{"rulesetEnforcement":"unavailable-on-plan"}` only when the repository's plan can't enforce rulesets.

In a public repository, `--apply` also creates an Actions event policy that lets `standards-auto-merge.yml` run on `pull_request_target`, which GitHub blocks there by default. If your own policy restricts actors, allow `dependabot[bot]`, the broker App, and everyone who can push.

Give every repository a description (`gh repo edit --description`): one phrase that says what it does, in the language of its users, without a final period or the tech stack.

## Automatic sync

Unless `sync-standards.local.json` sets `"autoSync": false`, a weekly run keeps one sync pull request open from `standards-sync/update`. Commits you add to that branch to adapt the consumer survive the next run, but the description doesn't. The workflow owns the `standards-sync/` branch namespace and closes every other pull request from it.

The run uses the CLI from the standards commit it syncs, and the synced repository then runs the CLI from the same commit, so a CLI change that breaks the consumer shows up as a failed `check` on the sync pull request.

The workflow and Standards auto-merge use the repository owner's private broker App, whose credentials are in `ci.broker_app` of `secrets/ci.yaml`. Install the App on the repository and run `bun standards creds add github --dest ci:ci.broker_app`. A repository with `"autoSync": false` may go without the App by having no `secrets/ci.yaml`.

## Auto-merge

Once every required check passes, Dependabot's minor and patch updates and the sync pull request merge themselves. Major updates, updates without a semantic version such as Nix flake inputs, and repositories without an enforced `check` rule stay manual.

- Auto-merge waits only for required checks, so declare any other check that a dependency update can break as required in `.github/settings.local.json`.
- A commit from anyone but the bots turns auto-merge off for good, and so does turning it off by hand or closing the pull request. A person then merges the pull request or turns auto-merge back on.
- The workflow keeps these pull requests up to date with main, except those whose checks failed. After a rerun passes, wait for the next push to main, or comment `@dependabot rebase`. Don't update the branch from the pull request page, because that adds a commit from you.

## A `SOPS_AGE_KEY` scoped to an environment

When the key belongs to a GitHub Environment, set the Actions variable `CI_SECRETS_ENVIRONMENT` to its name at repository or organization scope. An environment-level variable comes too late, because GitHub resolves a job's environment before the job starts. Don't copy the key into repository secrets instead.
