# Contributing to Endfield Calc

Fork the repository and open a pull request from a topic branch. Use the existing commit prefixes `Add:`, `Fix:`, `Update:` and `Refactor:`. For a bug report, describe how to reproduce it, what you expected and what happened.

## Game data

For the calculator’s 1.5 refresh (`3c5104c`), use EndfieldData `6e7185011c8e` and EndfieldAssets `cbca0c6e46d0`. From the calculator checkout, compare the submodule revisions before regenerating. Older tables can drop valid items and recipes.

```sh
git -C ../endfield-data-extract submodule status
pnpm run extract:all
git diff -- src public
```

The scripts read the two submodules under `../endfield-data-extract/`. Set `ENDFIELD_DATA_DIR` or `ENDFIELD_ASSETS_DIR` for another layout. The 1.5 refresh kept the previous mining caps because it lacked a matching `TotalFactoryRegions.json`. Without that scene, the full refresh reports the skipped stage and keeps the checked-in caps. To regenerate the caps, run `pnpm run extract:raw-caps`. This command fails if the scene is missing.

For icons, run `extract:ids`, `extract:icons`, then `extract:item-colors` with `pnpm run`. Set `ENDFIELD_IMAGES_DIR` to use a separate sprite export. Run `pnpm run extract:url-codes` when updating the share-code registries. Individual extraction commands are listed in [package.json](package.json).

## Translations

Edit interface text in `public/locales/`. Regenerate game names from game data. For namespace ownership, new keys and official terminology, see the [translation guide](.claude/rules/i18n.md).

## Before a pull request

Run `pnpm lint`, `pnpm vitest run` and `pnpm build`. Check `pnpm knip` for newly unused exports. For data updates, review the generated diff for unexpected removals. Contributions use the project’s [MIT license](LICENSE).
