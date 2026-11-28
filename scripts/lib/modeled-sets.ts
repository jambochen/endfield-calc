/**
 * Single source of truth for the auto-derived "modeled" id sets.
 *
 * The calculator's domain is a strict subset of the upstream game data:
 *   - facilities = buildings that run recipes OR transport buildings
 *     (the Group-A allowlist of source/sink facilities) OR fluid-consume
 *     buildings (today: `liquid_cleaner_1`, already in the allowlist).
 *   - recipes    = upstream `FactoryMachineCraftTable` entries whose
 *     `machineId` is in the facility set, PLUS synthesised
 *     `fluid_consume_*` recipes derived from `FactoryFluidConsumeTable`
 *     (one per (building, liquid) pair).
 *   - items      = union of all auto-recipe I/O ids.
 *
 * Manual additions (`src/data/manual-{facilities,recipes}.ts`) and
 * sentinels (`__multi_target__`) are merged on top by `manual.ts`.
 *
 * Group-A allowlist mirrors the historical `build-facilities.ts` set:
 * `loader_1` (Depot Loader, solid-disposal sink — Phase 4 placeholder),
 * `pump_1` / `pump_2` (liquid raw sources), `liquid_cleaner_1` (Water
 * Treatment Unit, runs fluid-consume recipes), `unloader_1` (Depot
 * Unloader, solid raw source), `gas_pump_1` (1.4 gas raw source — the
 * "Gas Extractor" that sits on gas vents, `FactoryGasMinerTable`), and
 * `vaporizer_1` (1.4 gas-environment generator — no upstream recipes;
 * the calculator synthesises its 6/min env-gas drain from
 * `src/data/gas-sustain.ts` and needs the Facility entry for building/
 * tile/power totals).
 */
import { readJson, readJsonWithHashIdsAsStrings } from "./io";
import { tablePath } from "./paths";

export const GROUP_A_ALLOWLIST: ReadonlySet<string> = new Set([
  "loader_1",
  "pump_1",
  "pump_2",
  "liquid_cleaner_1",
  "unloader_1",
  "gas_pump_1",
  "vaporizer_1",
]);

interface RawMachineRecipe {
  id: string;
  machineId: string;
  ingredients?: Array<{ group?: Array<{ id: string; count?: number }> }>;
  outcomes?: Array<{ group?: Array<{ id: string; count?: number }> }>;
  progressRound: number;
  formulaGroupId?: string;
  /** Hash-id localization handle for the recipe's display name. */
  formulaDesc?: { id: string; text?: string };
  /**
   * 1.4+: gas-environment requirement. Non-zero = the machine must sit
   * inside a vaporizer aura of this env id (1=inert, 2=water/humidity,
   * 3=acid, 4=xiranite — see `FactoryVaporizerTable.groups[].genEnv`).
   */
  gasEnv?: number;
}

interface RawFluidConsume {
  id: string;
  liquidable: string[];
  msPerRound: number;
}

export interface RecipeItemRef {
  itemId: string;
  amount: number;
}

export interface AutoRecipe {
  id: string;
  inputs: RecipeItemRef[];
  outputs: RecipeItemRef[];
  facilityId: string;
  craftingTime: number;
  /**
   * Surfaced for callers that join recipes against tech nodes
   * (extract-aic relies on `formulaGroupId` to bind recipes to mode
   * unlocks). Undefined for synthesised fluid-consume recipes.
   */
  formulaGroupId?: string;
  /**
   * Hash-id handle for the recipe's localized name. Undefined for
   * synthesised fluid-consume recipes (no upstream name; recipe.json
   * deliberately omits them).
   */
  formulaDescId?: string;
  /** Provenance — only `"machine-craft"` recipes have `formulaGroupId`. */
  source: "machine-craft" | "fluid-consume";
  /**
   * 1.4+: non-zero when the recipe requires a vaporizer gas environment
   * (upstream `gasEnv`). Undefined when absent or 0 — recipes.ts only
   * emits the field for env-gated recipes.
   */
  gasEnv?: number;
}

export interface AutoModeled {
  /** Facilities derivable from upstream (no manual additions). */
  autoFacilityIds: Set<string>;
  /** Recipes derivable from upstream (no manual additions). */
  autoRecipes: AutoRecipe[];
  /** Items referenced by `autoRecipes` (union of I/O ids). */
  autoItemIds: Set<string>;
}

/**
 * Flatten a `[{group:[{id,count}]}, ...]` block to a flat
 * `RecipeItemRef[]`. Upstream encodes multi-output recipes as multiple
 * groups (`liquid_purifier_xiranite_poly_1` → 2 groups, one per output);
 * multi-item AND-style ingredients as multiple items in one group
 * (`filling_bottled_copperenr_xiranite_lowpoly` → 1 group of 2 items).
 * Either way we emit them as a flat list in source order — matches the
 * historic hand-authored `recipes.ts` shape.
 */
function flattenGroups(
  groups: Array<{ group?: Array<{ id: string; count?: number }> }> | undefined,
): RecipeItemRef[] {
  const out: RecipeItemRef[] = [];
  for (const g of groups ?? []) {
    for (const it of g.group ?? []) {
      out.push({ itemId: it.id, amount: it.count ?? 0 });
    }
  }
  return out;
}

/**
 * Compute the auto-derived modeled sets from upstream game-data tables.
 * Reads:
 *   - `FactoryMachineCraftTable.json` (recipe definitions)
 *   - `FactoryFluidConsumeTable.json`  (per-building liquidable list)
 *
 * Performs no `ENDFIELD_DATA_DIR` existence check — callers should run
 * `paths.ensureDataDir(...)` before invoking.
 */
export function computeAutoModeled(): AutoModeled {
  // Hash-aware reader: pre-quotes `formulaDesc.id` so the 64-bit hash
  // survives JSON.parse without precision loss. `name.id`/etc. also get
  // quoted but are no-op here (machine-craft entries don't carry them).
  const machineCraft = readJsonWithHashIdsAsStrings<
    Record<string, RawMachineRecipe>
  >(tablePath("FactoryMachineCraftTable"));
  const fluidConsume = readJson<Record<string, RawFluidConsume>>(
    tablePath("FactoryFluidConsumeTable"),
  );

  // 1. Facility set: machineCraft.machineId ∪ allowlist ∪ fluidConsume keys.
  const autoFacilityIds = new Set<string>(GROUP_A_ALLOWLIST);
  for (const r of Object.values(machineCraft)) {
    if (r.machineId) autoFacilityIds.add(r.machineId);
  }
  for (const k of Object.keys(fluidConsume)) {
    autoFacilityIds.add(k);
  }

  // 2. Recipes: machine-craft entries whose machineId ∈ facility set.
  const autoRecipes: AutoRecipe[] = [];
  for (const r of Object.values(machineCraft)) {
    if (!r.machineId || !autoFacilityIds.has(r.machineId)) continue;
    const recipe: AutoRecipe = {
      id: r.id,
      inputs: flattenGroups(r.ingredients),
      outputs: flattenGroups(r.outcomes),
      facilityId: r.machineId,
      craftingTime: r.progressRound,
      formulaGroupId: r.formulaGroupId,
      formulaDescId: r.formulaDesc?.id,
      source: "machine-craft",
    };
    if (typeof r.gasEnv === "number" && r.gasEnv !== 0) {
      recipe.gasEnv = r.gasEnv;
    }
    autoRecipes.push(recipe);
  }

  // 3. Synthesised fluid-consume recipes (one per building × liquid).
  //    id format: `fluid_consume_<building>_<item>`; empty outputs (pure
  //    disposal); craftingTime = msPerRound / 1000 (game ticks → seconds).
  for (const [buildingId, e] of Object.entries(fluidConsume)) {
    if (!autoFacilityIds.has(buildingId)) continue;
    const seconds = e.msPerRound / 1000;
    for (const item of e.liquidable) {
      autoRecipes.push({
        id: `fluid_consume_${buildingId}_${item}`,
        inputs: [{ itemId: item, amount: 1 }],
        outputs: [],
        facilityId: buildingId,
        craftingTime: seconds,
        source: "fluid-consume",
      });
    }
  }

  // 4. Items: union of all recipe I/O ids.
  const autoItemIds = new Set<string>();
  for (const r of autoRecipes) {
    for (const i of r.inputs) autoItemIds.add(i.itemId);
    for (const o of r.outputs) autoItemIds.add(o.itemId);
  }

  return { autoFacilityIds, autoRecipes, autoItemIds };
}
