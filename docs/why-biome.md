# Why Biome

The `bun` payload lints and formats with Biome, which replaced ESLint and Prettier because it was the only stable tool that both linted and formatted in one fast binary.

Biome's weak spot is its type-aware rules, such as `noFloatingPromises`. They rely on Biome's own type inference instead of the TypeScript checker, so they resolve fewer types and have needed repeated fixes for false positives and slowdowns. Two alternatives get their types from a full checker: Oxlint's type-aware mode, which runs on TypeScript, and Bun's built-in `bun lint`, which uses `bun check`.

Replace Biome only when an alternative, together with a stable formatter, finds more real bugs than Biome on this repository and a few consumers, at a comparable false-positive rate and run time. The bar is high because a switch rewrites `biome.base.jsonc`, every `biome-ignore` comment, and the lint scripts in every consumer. Between two alternatives that pass, prefer Bun's `bun lint` and `bun fmt`, because they ship with the Bun version the standards already pin, which removes a dependency and its version holds.
