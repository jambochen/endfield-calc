# Working on Endfield Calc

For game-data revisions, extraction commands, translations and pre-PR checks, see [Contributing](CONTRIBUTING.md).

## IDs, production totals and tests

- Pass typed game IDs through callers or look them up. Create runtime bin IDs with `makeBinId`. Only that function may cast to `BinId` in production code.
- Use `aggregateBinTotals` for buildings and power, including source facilities. Several recipes can share one building.
- Import `MIN_VISIBLE_RATE_PER_MIN` wherever the packer or a mapper filters visible flows.
- Read limit violations from `plan.warnings` using `OVER_LIMIT_WARNING_KINDS`. The UI and optimizer must agree on feasibility.
- Test solver logic with synthetic recipes. For game-data regressions, use the real item IDs and assert expected rates with `toBeCloseTo(value, 3)`. Use `assertFlowIntegrity` for mapper regressions.

## Task references

| When changing | Read |
|---|---|
| LP constraints, recipe selection, solver transport or failure handling | [Solver](.claude/rules/solver.md) |
| Building counts, shared slots or port caps | [Packer](.claude/rules/packer.md) |
| Max, Fit or cancellation | [Optimizer](.claude/rules/optimizer.md) |
| Cycles and startup inventory | [Prefill](.claude/rules/prefill.md) |
| Flow edges, pickup counts or layout | [Mappers](.claude/rules/mappers.md) |
| Raw supply, mining caps or source facilities | [Raw materials](.claude/rules/raws.md) |
| Region settings, research, onboarding or persistence | [Domain settings](.claude/rules/domain-settings.md) |
| Locale files, name extraction or game terminology | [Translations](.claude/rules/i18n.md) |
