# Why `bun lint` and `bun fmt`

The `bun` payload lints and formats with Bun's own `bun lint` and `bun fmt`. Until January 2027 it used Biome.

`bun lint` has been stable since Bun 1.5.0. Its rules that need types get them from a full type checker, while Biome worked out types itself and resolved fewer of them. On this repository it found three unawaited `bun:test` assertions that Biome had missed, and it caught more of the bugs planted for the comparison. Both tools together ran two to five times faster than `biome check`, and they come with the Bun version that the standards already pin, which removes a dependency and its version hold. [#751](https://github.com/davidvornholt/standards/issues/751) holds the measurements.

Two things got worse. Nothing lints CSS any more, and the default rules are noisy, so `bunfig.toml` turns on the rules that find bugs and lists the others with the reason they are off.

Oxlint was the other candidate. `bun lint` runs the same rules under the same names, in one process and on a faster type checker, without the extra package that Oxlint needs for types.

## Limits to know about

- The shared `tsconfig.json` leaves `noUncheckedIndexedAccess` off, so `list[0]` counts as defined. Don't turn on a rule that removes "unnecessary" checks, because its fix would remove checks that matter.
- `--fix` can change more than the style. Run `check-types` and the tests after it, because `bun run check:fix` runs them at the same time as the fixes.
