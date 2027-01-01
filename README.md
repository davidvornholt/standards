# standards

When a coding agent fixes what a code review found, the fix is new code that nobody has reviewed. `review-fix` is an agent skill for that: a separate agent reviews a pull request, the blocking problems it finds get fixed, and a new agent reviews the whole pull request again, with a [hard stop](https://david.vornholt.online/posts/review-loop-ran-for-46-hours) after at most three reviews. It ends with one comment on the pull request that lists every finding and what became of it.

In [a comparison on 18 changes](https://david.vornholt.online/posts/review-fix-versus-greptile) with 31 serious bugs between them, review-fix fixed 28 and Greptile, a commercial AI reviewer, fixed 9. Every bug, review and fix is published there, so you can check the count.

The rest of this repository is the set of agent rules, skills, and quality checks that I use in my own repositories, with a CLI that keeps them up to date. All of it is under the MIT license.

## Try review-fix

You need [Node.js](https://nodejs.org) 22.20 or later, a coding agent that can start subagents, such as Claude Code or Codex, and the [GitHub CLI](https://cli.github.com), logged in. In the repository of the pull request, run:

```sh
npx skills add davidvornholt/standards --skill review-fix
```

It asks which agents to install the skill for. Add `-g` to install it for all your repositories instead of this one. Then ask your agent:

```text
Use the review-fix skill on pull request 12.
```

The reviewers run on GPT-6.3 Astra at medium effort. A security-sensitive change also gets one security review by Claude Opus 5.6. Claude Code can run GPT-6.3 Astra only through the [Codex CLI](https://github.com/openai/codex), installed and logged in. Codex alone can't run Claude Opus 5.6, so it leaves the security review out or runs it on another model.

In [a comparison of four model setups](https://david.vornholt.online/posts/cheap-ai-code-reviews), cheaper models missed three real bugs that an earlier version, GPT-6 Astra, found. If your agent can't run one of these models, name another, for example `Use the review-fix skill on pull request 12, with Claude Opus 5.6 reviewers.` Choose a strong one, because a review that misses a bug reads like a review of a clean change.

The skill keeps the pull request in draft while it works, pushes its fixes to the branch, which needs permission to push there, and opens issues for the findings that don't block the merge but that someone would run into. It also cuts comments and documentation that it doesn't find worth reading, so look at what it removed before you merge.

## Adopt all of the standards

A repository can take one of two sets of files:

- `core`, for a repository in any language: an `AGENTS.md` with rules for agents, the skills `ci-pipelines`, `declarative-infra`, `issues`, `prs`, `review-fix`, `secrets-and-config`, and `standards-sync` in `.agents/skills` (linked from `.claude/skills`), a weekly GitHub Actions workflow that opens a pull request when the standards change, a CI workflow that runs `check`, declared GitHub repository settings, and a workflow that auto-merges the weekly pull request.
- `bun`, the default, for a TypeScript monorepo that uses Bun: everything in `core`, plus more skills, a strict lint, format, and TypeScript configuration, a CI workflow that runs the whole quality gate in place of `check` alone, a Dependabot configuration, and a `justfile`.

The CLI, [`@davidvornholt/standards`](packages/standards-cli), copies the files into a repository and records what it copied in `sync-standards.lock`, so `check` reports any synced file that was edited by hand. A repository adds its own agent rules below the `## Project-specific rules` heading at the end of `AGENTS.md`, which sync never changes.

Install [Bun](https://bun.sh). Then, in a Git repository, take the core files with the weekly sync turned off, which needs no secrets, GitHub repository, or GitHub App:

```sh
echo '{ "payload": "core", "autoSync": false }' > sync-standards.local.json
bunx @davidvornholt/standards init
bash .agents/skills/standards-sync/scripts/standards.sh check
```

If the repository already has an `AGENTS.md`, `init` stops and asks you to move its content below a `## Project-specific rules` heading at its end. Move the content of a `CLAUDE.md` there too and delete it, because Claude Code by default loads `AGENTS.md` only in a repository without a `CLAUDE.md`. From then on, run the CLI as `bash .agents/skills/standards-sync/scripts/standards.sh <command>`, which runs the standards commit that `sync-standards.lock` records, as CI does. In a Bun repository, `bun standards <command>` runs the same script. Its `sync` command takes the newest standards. To adopt the Bun payload or the automatic sync, follow [Adopt the standards](docs/adoption.md), which also says which parts need your own GitHub App and secrets.

## Maintain this repository

- For testing unpublished canonical changes, CodeBuild runners, and the Nix package, see [Operations](docs/operations.md).
- To decide where a change belongs, use the [standards-sync skill](.agents/skills/standards-sync/SKILL.md).
- For why the standards lint and format with Bun instead of Biome, see [Why `bun lint` and `bun fmt`](docs/why-bun-lint.md).

## Release the CLI

Repositories that use the standards run the CLI from the commit their `sync-standards.lock` records, so a merged CLI change reaches them with their next sync, without a release. The npm package matters only for commands run through `bunx`: `init`, which sets up a repository before it has a lock, and `creds apply` in the renewal issues that `creds watch` opens. Any agent may cut a release, without asking, when a merged change affects either. In one pull request, change the version in `packages/standards-cli/package.json`, then run `bun install` to update `bun.lock`. After the pull request merges and the `Standards` push run for its commit passes, the publish workflow publishes the package to npm through trusted publishing and creates the matching tag and GitHub Release. If publication fails, rerun the failed publish run. It verifies an already published version before it creates the missing tag and Release.
