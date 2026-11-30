/**
 * Generate `src/data/recipes.ts` + per-locale `recipe.json` files
 * (`public/locales/<lang>/recipe.json`) from Arknights: Endfield game
 * data.
 *
 * Reads:
 *   - $ENDFIELD_DATA_DIR/TableCfg/FactoryMachineCraftTable.json
 *   - $ENDFIELD_DATA_DIR/TableCfg/FactoryFluidConsumeTable.json
 *   - $ENDFIELD_DATA_DIR/TableCfg/I18nTextTable_<LANG>.json (per locale)
 *
 * Writes:
 *   - src/data/recipes.ts
 *   - public/locales/<lang>/recipe.json (one per supported locale)
 *
 * Set composition:
 *   - Machine-craft recipes from `FactoryMachineCraftTable` whose
 *     `machineId` is in the modeled facility set. `craftingTime =
 *     progressRound`; `inputs`/`outputs` flattened from the
 *     `ingredients`/`outcomes` group structure. 1.4+: recipes with a
 *     non-zero `gasEnv` (vaporizer-environment requirement) carry it
 *     verbatim — the calculator joins it against
 *     `src/data/gas-sustain.ts:vaporizerEnvs`.
 *   - 3 synthesised `fluid_consume_*` recipes (one per (building, item)
 *     pair in `FactoryFluidConsumeTable.liquid_cleaner_1.liquidable`).
 *     `craftingTime = msPerRound / 1000`, empty `outputs` (pure
 *     disposal). No upstream localized name — these are intentionally
 *     omitted from `recipe.json`.
 *   - 2 manual synthetic recipes (`liquid_clean_gate_1_{byproduct,
 *     disposal}`) live in `src/data/manual-recipes.ts` and are merged
 *     in the `@/data` barrel — this script never emits them. Their
 *     names are preserved in `recipe.json` via the preserve-merge.
 *
 * Hash IDs (`formulaDesc.id`) are 64-bit signed integers — handled by
 * `readJsonWithHashIdsAsStrings` (centralised in `lib/io.ts`).
 *
 * Run: `pnpm run extract:recipes`
 */
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { toLF, writeStable } from "./lib/io";
import { LANG_MAP, loadI18nTable, writeNameBundle } from "./lib/locales";
import {
  computeAutoModeled,
  type AutoRecipe,
  type RecipeItemRef,
} from "./lib/modeled-sets";
import { ensureDataDir, REPO_ROOT } from "./lib/paths";

const SCRIPT_TAG = "extract-recipes";
const OUT_PATH = path.join(REPO_ROOT, "src", "data", "recipes.ts");

// ---------------------------------------------------------------------------
// Emit
// ---------------------------------------------------------------------------

function fmtItemRef(i: RecipeItemRef): string {
  return `{ itemId: ItemId.${idToEnumKey(i.itemId)}, amount: ${i.amount} }`;
}

/**
 * Format `inputs:` / `outputs:` field. Single-line if the full assembled
 * `    <label>: [...],` line fits in 80 columns; otherwise wrap items
 * one per line. Empty arrays are always inline (`[]`). Matches the
 * Prettier convention used in the existing `recipes.ts`.
 */
function fmtRecipeItemsField(
  label: "inputs" | "outputs",
  items: RecipeItemRef[],
): string {
  if (items.length === 0) return `    ${label}: [],`;
  const inline = `[${items.map(fmtItemRef).join(", ")}]`;
  const single = `    ${label}: ${inline},`;
  if (single.length <= 80) return single;
  const lines = items.map((i) => `      ${fmtItemRef(i)},`);
  return `    ${label}: [\n${lines.join("\n")}\n    ],`;
}

function fmtFlows(r: AutoRecipe): string[] {
  const model = r.projector;
  if (!model) return [fmtRecipeItemsField("inputs", r.inputs), fmtRecipeItemsField("outputs", r.outputs)];
  const lines = ["    ...projectorFlows({", `      mode: "${model.mode}",`, `      fuel: ${fmtItemRef(model.fuel)},`];
  if (model.mode === "proportional") {
    lines.push(`      feeds: [${model.feeds.map(fmtItemRef).join(", ")}],`,
      `      products: [${model.products.map(fmtItemRef).join(", ")}],`);
  } else {
    lines.push("      lanes: [");
    for (const { feed, product, group } of model.lanes) {
      lines.push(`        { feed: ${fmtItemRef(feed)}, product: ${fmtItemRef(product)}, group: ${group} },`);
    }
    lines.push("      ],");
  }
  return [...lines, "    }),"];
}

function fmtRecipe(r: AutoRecipe): string {
  const lines = [
    "  {",
    `    id: RecipeId.${idToEnumKey(r.id)},`,
    ...fmtFlows(r),
    `    facilityId: FacilityId.${idToEnumKey(r.facilityId)},`,
    `    craftingTime: ${r.craftingTime},`,
  ];
  if (typeof r.gasEnv === "number") {
    lines.push(`    gasEnv: ${r.gasEnv},`);
  }
  if (r.facilitiesPerRun && r.facilitiesPerRun > 1) {
    lines.push(`    facilitiesPerRun: ${r.facilitiesPerRun},`);
  }
  if (r.coveredByLayout) lines.push(`    coveredByLayout: RecipeId.${idToEnumKey(r.coveredByLayout)},`);
  if (r.chainEndpointLoads) lines.push(`    chainEndpointLoads: [${r.chainEndpointLoads.join(", ")}],`);
  if (r.chainEndLoadLoss) lines.push(`    chainEndLoadLoss: ${r.chainEndLoadLoss},`);
  lines.push("  }");
  return lines.join("\n");
}

function emitDataFile(recipes: AutoRecipe[]): string {
  const header = `import { projectorFlows } from "@/types/projector";
import { ItemId, RecipeId, FacilityId } from "@/types/constants";
import type { Recipe } from "@/types";

export const recipes: Recipe[] = [
`;
  const body = recipes.map(fmtRecipe).join(",\n") + ",\n";
  const footer = "];\n";
  return header + body + footer;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  console.log(`[${SCRIPT_TAG}] Computing auto-modeled recipes…`);

  const { autoRecipes } = computeAutoModeled();

  // Sort by enum key (matches the existing file's locale-aware order).
  const sorted = [...autoRecipes].sort((a, b) =>
    idToEnumKey(a.id).localeCompare(idToEnumKey(b.id), "en-US"),
  );

  // 1. Emit src/data/recipes.ts.
  writeStable(OUT_PATH, toLF(emitDataFile(sorted)));

  // 2. Emit public/locales/<lang>/recipe.json per locale.
  //    Machine-craft recipes have `formulaDescId` (i18n hash); fluid-
  //    consume recipes don't (no upstream name; we deliberately don't
  //    invent one). The synthetic `liquid_clean_gate_1_*` manual recipe
  //    names are carried forward via `preserveExisting`.
  let bundlesWritten = 0;
  for (const [appLang, gameLang] of Object.entries(LANG_MAP)) {
    const i18n = loadI18nTable(gameLang);
    if (!i18n) {
      console.warn(
        `[${SCRIPT_TAG}] Missing I18n for ${appLang} (${gameLang}); skipping`,
      );
      continue;
    }
    const bundle: Record<string, string> = {};
    let resolved = 0;
    let missing = 0;
    for (const r of sorted) {
      const hashes = r.combinedFormulaDescIds ?? (r.formulaDescId ? [r.formulaDescId] : []);
      if (hashes.length === 0) continue;
      const names = hashes.map((hash) => i18n[hash]);
      if (names.every((name) => typeof name === "string" && name.length > 0)) {
        bundle[r.id] = names.join(" / ");
        resolved++;
      } else {
        missing++;
      }
    }
    const { outPath, preserved } = writeNameBundle(
      appLang,
      "recipe",
      bundle,
      true,
    );
    bundlesWritten++;
    console.log(
      `[${SCRIPT_TAG}] ${appLang.padEnd(8)} -> ${path.relative(REPO_ROOT, outPath)} (resolved: ${resolved}, missing: ${missing}, preserved: ${preserved})`,
    );
  }

  // Summary
  const machineCraft = sorted.filter((r) => r.source === "machine-craft");
  const fluidConsume = sorted.filter((r) => r.source === "fluid-consume");
  const envGated = sorted.filter((r) => typeof r.gasEnv === "number");
  console.log("");
  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, OUT_PATH)}`);
  console.log(`  recipes emitted:                   ${sorted.length}`);
  console.log(`    machine-craft:                   ${machineCraft.length}`);
  console.log(`    fluid-consume (synthesised):     ${fluidConsume.length}`);
  console.log(
    `    with gasEnv requirement:         ${envGated.length}  (${envGated.map((r) => `${r.id}:${r.gasEnv}`).join(", ") || "—"})`,
  );
  console.log(`  recipe.json locales written:       ${bundlesWritten}`);
}
