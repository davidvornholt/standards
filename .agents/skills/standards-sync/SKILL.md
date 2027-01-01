---
name: standards-sync
description: Use when changing a file the standards sync manages (listed in `sync-standards.json`, such as `AGENTS.md`, `bunfig.toml`, `justfile`, canonical skills, or the standards workflows), changing sync behavior, propagating standards, or running the standards CLI.
---

# Standards sync

The canonical files live in davidvornholt/standards and are mirrored into every consumer repository. A consumer's copy is read-only: the next sync overwrites a local edit, and `standards check` reports it as drift. So before editing, find which class the path belongs to:

| Class | How to recognize it | Where a change goes |
| --- | --- | --- |
| Synced | `AGENTS.md`, or listed in a payload or add-on of `sync-standards.json`, or inside a listed directory | The standards repository, which edits canonical files directly |
| Project-owned | Seeded once by `init` from `template/`, or an extension point below | The consumer, freely |
| Generated | Rebuilt by the CLI, such as `sync-standards.lock` | Its inputs, then regenerate |

A change that every consumer should get belongs upstream, and a change for one consumer in that consumer's extension point. Don't copy canonical logic into a project-owned file to change it locally.

`sync-standards.local.json` selects what a consumer receives. `"payload"` is `bun`, the default, or `core`, for a repository in any language, which leaves out the Bun workspace tooling. `"addons"` names opt-in sets of files, such as `pr-preview` for [pull request previews](../declarative-infra/references/pr-previews.md).

Sync also edits two kinds of project-owned files. It raises Bun pins that are below the Bun the standards run, and never lowers one. In Dockerfiles that copy workspace manifests by name, it keeps the COPY lines of the synced packages up to date.

## Running the CLI

`bun standards help` lists the commands. In a repository without a Bun workspace, run `bash .agents/skills/standards-sync/scripts/standards.sh <command>` from the root wherever a skill writes `bun standards <command>`. It needs Bun installed. Use `bunx @davidvornholt/standards` only for `init`, because it runs whatever version Bun resolves instead of the one the repository is locked to.

## Extension points

| Canonical path | Consumer extension |
| --- | --- |
| `bunfig.toml` | Below its `# Project-specific settings` line |
| `lint-rules/standards.js` | `lint-rules/repository.js` |
| `AGENTS.md` | Below its `## Project-specific rules` heading |
| `justfile` and `secrets.just` | `local.just` |
| `.github/settings.json` | `.github/settings.local.json`, which can only add stricter settings, rulesets, and labels |
| `.github/dependabot.yml` | Below its `# Project-specific updates` line |
| `.agents/skills/*` | Unmanaged sibling skill directories |
| `.github/workflows/standards-sync.yml` | `sync-standards.local.json` |
| `.mise/config.toml` | `mise.toml` |
| `nix/standards-bun.nix` and `nix/bun-archives.json` | `flake.nix` and `dev-shell.local.nix` |
| `nix/package-source.nix`, `nix/package-source-check.nix`, and `nix/bun-lock-deps.nix` | `flake.nix` and `nix/package.nix` |

A repository's own Dependabot blocks can't repeat a shared block's ecosystem, directory, and target branch, so a hold on a shared block goes upstream.

Before changing declared repository settings, the automatic sync workflow, or Standards auto-merge, read [GitHub settings, automatic sync, and auto-merge](references/github.md).
