/**
 * Manual / synthetic id seeding for the constants generator.
 *
 * The calculator carries hand-authored ids that have no upstream
 * counterpart and must be unioned into the generated enums:
 *
 *   - **Sentinels** — `__multi_target__` (the multi-target UI marker).
 *     Hard-coded here; not derivable from any table.
 *   - **Manual data files** — both retired: `manual-facilities.ts`
 *     (`LIQUID_CLEAN_GATE_1`) and `manual-recipes.ts` (the two
 *     `liquid_clean_gate_1_*` synthetic recipes) are superseded by the
 *     generated `src/data/region-subsystems.ts` (ids seeded via
 *     `computeRegionSubsystems` in `extract-ids`). The scan below is a
 *     silent no-op while the files are absent; it remains so any future
 *     manual data file slots back in without generator changes.
 *
 * The orphan-guard (run separately by `extract-ids`) catches any src/
 * reference whose id isn't in the freshly-emitted enum — so this
 * seeding pass only needs to cover the ids that the codebase relies on
 * being present beyond the auto-modeled set.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { parseEnumBlock, type EnumEntry } from "./enum-parse";
import { REPO_ROOT } from "./paths";

const CONSTANTS_PATH = path.join(REPO_ROOT, "src", "types", "constants.ts");
const MANUAL_FACILITIES_PATH = path.join(
  REPO_ROOT,
  "src",
  "data",
  "manual-facilities.ts",
);
const MANUAL_RECIPES_PATH = path.join(
  REPO_ROOT,
  "src",
  "data",
  "manual-recipes.ts",
);

/** Sentinel ids not present in any upstream or manual file. */
const SENTINEL_ITEM_IDS: readonly string[] = ["__multi_target__"];

export interface ManualSeed {
  /** Item id values (e.g. `item_liquid_sewage`) referenced or sentinelled. */
  itemIds: Set<string>;
  /** Recipe id values (e.g. `liquid_clean_gate_1_byproduct`). */
  recipeIds: Set<string>;
  /** Facility id values (e.g. `liquid_clean_gate_1`). */
  facilityIds: Set<string>;
}

function buildKeyToValue(entries: EnumEntry[]): Map<string, string> {
  return new Map(entries.map((e) => [e.key, e.value]));
}

/** All `<Enum>.<KEY>` matches in `text` for the given enum identifier. */
function scanRefs(text: string, enumName: string): string[] {
  const re = new RegExp(`${enumName}\\.([A-Z_][A-Z0-9_]*)`, "g");
  const out: string[] = [];
  for (const m of text.matchAll(re)) out.push(m[1]);
  return out;
}

/**
 * Compute the manual / sentinel seed sets by reading `manual-*.ts` and
 * resolving enum-key refs via the current `constants.ts`. Missing
 * manual files are silently treated as empty (lets the generator run
 * before `manual-recipes.ts` exists on first introduction).
 */
export function computeManualSeed(): ManualSeed {
  const itemEntries = parseEnumBlock(CONSTANTS_PATH, "ItemId").entries;
  const recipeEntries = parseEnumBlock(CONSTANTS_PATH, "RecipeId").entries;
  const facilityEntries = parseEnumBlock(CONSTANTS_PATH, "FacilityId").entries;

  const itemByKey = buildKeyToValue(itemEntries);
  const recipeByKey = buildKeyToValue(recipeEntries);
  const facilityByKey = buildKeyToValue(facilityEntries);

  const itemIds = new Set<string>(SENTINEL_ITEM_IDS);
  const recipeIds = new Set<string>();
  const facilityIds = new Set<string>();

  for (const file of [MANUAL_FACILITIES_PATH, MANUAL_RECIPES_PATH]) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf-8");
    for (const key of scanRefs(text, "ItemId")) {
      const v = itemByKey.get(key);
      if (v) itemIds.add(v);
    }
    for (const key of scanRefs(text, "RecipeId")) {
      const v = recipeByKey.get(key);
      if (v) recipeIds.add(v);
    }
    for (const key of scanRefs(text, "FacilityId")) {
      const v = facilityByKey.get(key);
      if (v) facilityIds.add(v);
    }
  }

  return { itemIds, recipeIds, facilityIds };
}
