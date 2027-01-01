# Why Biome

The `bun` payload uses Biome to lint and format. Biome was chosen in March 2026 because no other stable tool linted and formatted in one fast binary.

Biome's weak spot is its type-aware rules, such as `noFloatingPromises`. They rely on Biome's own type inference instead of a real type checker, so they resolve fewer types. They have needed repeated fixes for false positives and slowdowns, and `noUnnecessaryConditions` stays off because of its false positives. Two alternatives get their types from a full checker: Oxlint's type-aware mode, through `oxlint-tsgolint`, and Bun's built-in `bun lint`, through `bun check`.

Replace Biome only when an alternative, together with a stable formatter, finds more real bugs than Biome on this repository and a few consumers, at a comparable false-positive rate and run time. The bar is high because a switch rewrites `biome.base.jsonc`, the GritQL plugins, every `biome-ignore` comment, and the lint scripts in every consumer. Between two alternatives that pass, prefer Bun's `bun lint` and `bun fmt`, because they ship with the Bun version the standards already pin, which removes a dependency and its version holds.

## Decision on 2027-01-01: move to `bun lint` and `bun fmt`, once the user approves

`bun lint` has been stable since Bun 1.5.0, and together with `bun fmt` it passes the bar. It found three unawaited `bun:test` assertions in this repository that Biome missed, and it caught more seeded bugs than Biome. Together with `bun fmt`, it ran two to five times faster than `biome check`, type checking included. Its default rules are noisy, mostly strict typescript-eslint rules that flag `any`, and stale Bun types caused more. With only the rules that target bugs turned on, and `@types/bun` matching the pinned Bun, about 35 findings remained on four Biome-clean repositories, and three of them were real bugs. `bun fmt` follows Prettier and changes only a few percent of the TypeScript files that Biome formatted.

Oxlint is out. `bun lint` runs the same rules with the same names, in the same process and on a faster checker, without the extra `oxlint-tsgolint` package, and Oxfmt is still 0.x.

The switch waits on the user's approval in [#751](https://github.com/davidvornholt/standards/issues/751), which also holds the measurements and the migration plan. Until it lands, Biome stays and the rules in `biome.base.jsonc` apply.
