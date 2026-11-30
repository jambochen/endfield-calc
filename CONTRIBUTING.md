# Contributing to Endfield Calc

Fork the repository and open a pull request from a topic branch. Use the existing commit prefixes `Add:`, `Fix:`, `Update:` and `Refactor:`. For a bug report, describe how to reproduce it, what you expected and what happened.

## Game data

Use EndfieldData `19d202bca3ba` and EndfieldAssets `b87c1316fd97` for game version 1.7 (the November 27 revisions). From the calculator checkout, compare the submodule revisions before regenerating. Older tables can drop valid items and recipes. The historical 1.5 refresh (`3c5104c`) used EndfieldData `6e7185011c8e` and EndfieldAssets `cbca0c6e46d0`.

```sh
git -C ../endfield-data-extract submodule status
pnpm run extract:all
git diff -- src public
```

The scripts read the two submodules under `../endfield-data-extract/`. Set `ENDFIELD_DATA_DIR` or `ENDFIELD_ASSETS_DIR` for another layout. EndfieldData 1.7 includes `Json/LevelGenForRuntime/TotalFactoryRegions.json`, which supplies mining node counts and density levels. Without that scene, the full refresh reports the skipped stage and keeps the checked-in caps. To regenerate the caps directly, run `pnpm run extract:raw-caps`. This command fails if the scene is missing.

For icons, run `extract:ids`, `extract:icons`, `extract:items`, then `extract:item-colors` with `pnpm run`. The item catalog assigns image URLs only to icons present in the repository. Set `ENDFIELD_IMAGES_DIR` to use a separate sprite export. For checkouts that use the share-code registry, run `pnpm run extract:url-codes` against the existing registry to preserve assigned codes. Individual extraction commands are listed in [package.json](package.json).

The 1.7 refresh adds 57 items, four facilities and 142 calculator recipe entries, including modeled projector layouts. Of the 57 items, 44 have a factory production recipe. The nine harvested crops, two crop byproducts and two milk grades enter these chains through the Wuling depot.

Array recipes use the game's conversion rates and projector ranges to estimate steady-state throughput with material recirculation. Projector recipes record either proportional material flows or independently loaded [output lanes and capacity groups](GLOSSARY.md#projector-recipes). The solver charges Xiragen per placed forge and shares belt capacity across materials in the same projection area. Each side of a four-forge array can use its own mode. In a straight chain of opposed forge pairs, each interior array receives four projections and each endpoint receives two. The solver selects the mode of each array independently and shares its capacity across materials. The [Wuling regression tests](src/tests/lib/wuling-1-7.test.ts) give worked rates and, where a lower bound is known, check it against the plan. Their results apply to the specified material feeds and steady-state layout assumptions. Terrain, belt routing and startup need separate in-game verification.

## Translations

Edit interface text in `public/locales/`. Regenerate game names from game data. For namespace ownership, new keys and official terminology, see the [translation guide](.claude/rules/i18n.md).

## Before a pull request

Run `pnpm lint`, `pnpm vitest run` and `pnpm build`. Check `pnpm knip` for newly unused exports. For data updates, review the generated diff for unexpected removals. Contributions use the project’s [MIT license](LICENSE).
