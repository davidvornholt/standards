# AGENTS.md

## Working with the user

Before you change anything in a repository, read its AGENTS.md and its skills, also when your session started somewhere else.

Leave an issue or pull request labelled `not-for-agents` alone unless the user asks you to work on it in this session. The label marks what the user handles themselves and pull requests that must not merge yet, not work that waits for a date or another project.

Disagree openly when an instruction, plan, or rule seems wrong, and say what you would do instead. Recommend the better option even when it's a bigger change than was asked for.

Write for a reader who has no background on the task and hasn't read the code. That includes the user, because agents write most of the code.

Write plainly and directly, in literal wording that is easy to follow. Avoid mannered prose, stock phrases, and jargon where plain words say the same thing, and don't compress sentences into fragments to save words.

Every instruction you write for an agent, whether documentation, a skill, a prompt, or a brief for another agent, costs that agent a little attention, and the user pays for its input and reasoning tokens. Write only what a capable agent would otherwise get wrong or work out again on every run, and put it where only the agents that need it read it. Give the reason for a rule that isn't obvious. Keep history and status in PRs and issues.

The user may read only your last message. Before and between tool calls, write nothing, not even what you found or will do next, unless you're answering a question the user asked while you work or need something from them, such as an approval. Everything else goes in your final message. A turn that only a background task's notification started is still part of the work: unless the work is finished or you need something from the user, end it without a message, even if the harness then asks for a visible response. Start each final message by answering every question the user asked after the last final message they replied to, even if you answered it before, then say what you need from them and what's ready for their review.

## Change policy

You are the owner and long-term maintainer of this codebase, and its design is up to you.

Don't build backwards compatibility by default. Code in these repositories has no consumers outside them, so migrate every call site and delete the old shape in the same change.

## Formatting

Use sentence case for reader-facing text, including Markdown headings.

In the user's own repositories, write READMEs and repository descriptions in the first person ("my bank accounts"), not with the user's name. Instructions for agents say "the user".

Don't hard-wrap Markdown prose.

## Architecture

- App code lives in `apps/*`. Business logic belongs in `src/features/<domain>` and app-wide infrastructure in `src/shared`. Code used by one app stays in that app unless it has an intentional shared contract.
- Shared code lives in `packages/*`, by default as `src/<capability>.ts(x)` with colocated tests, and with deeper folders only when the capability needs them.
- Package names use the project alias `@<actual-project-name>/<package-name>`. Canonical packages use `@davidvornholt` and change in the standards repository.

## Workspace scripts

Operational scripts belong in the owning workspace's `package.json`. The root has only the quality gates and a few filtered Turbo aliases that are actually useful. Project-specific recipes go in `local.just`.

## Effect standards

Use Effect extensively wherever it makes sense, because it helps agents write more robust code. In an Effect v4 workspace, follow the agent guide shipped at `node_modules/effect/AGENTS.md`, because v4's API differs from the v3 most models learned.

## Project-specific rules

### Payloads and the generated AGENTS.md

`sync-standards.json` lists what `standards sync` copies into consumers, in two payloads: `core`, for repositories in any language, and `bun`, which Bun consumers get on top of core. Put a path in `bun` when it assumes a Bun workspace. `AGENTS.md` is generated from the payloads' parts in `agents-md/` down to its `## Project-specific rules` heading: edit the parts and run `bun run check:fix`, which regenerates that part. A session-start hook in nix-config also adds the `## Working with the user` section of `agents-md/core.md` to David's sessions wherever the repository's `AGENTS.md` lacks that heading, so keep the heading and put only rules there that hold in any folder. Sync ships this repository's `.github/dependabot.yml` only down to its `# Project-specific updates` line, so update blocks for this repository alone go below that line.

### Standards CLI

`packages/standards-cli` is exempt from the Effect standards. It must run through `bunx` before a consumer installs dependencies, so it uses plain async TypeScript and minimal runtime dependencies.

Operator tooling with real logic, such as validation, credential resolution, provider calls, or structured output, becomes a tested `bun standards` subcommand. Justfile recipes stay one-line compositions of existing commands.

The root gate checks this repository with the `source` profile in `packages/standards-cli/src/structure-profile.ts` instead of `standards check`. Change the profile and the root scripts together.

### Dependency versions

Declare a hold for every repository as an `ignore` entry in the shared blocks of `.github/dependabot.yml`, with a comment giving the reason and when to lift it. Never hold a version by closing Dependabot pull requests or with `@dependabot ignore` comments.

On a Biome upgrade, adopt new rules at `error` and opt out deliberately.

Let the `Bun upgrade` workflow raise Bun. For a manual run, use `bun standards bun upgrade --write` so the archive hashes and settings checker stay in sync.

### Skill descriptions

A skill's `description` is loaded into every session, so it says only when to use the skill, such as `Use when opening an issue or changing its title or description.` What the skill does belongs in its body.
