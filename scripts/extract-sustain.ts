/**
 * Generate the 1.4 gas-sustain data + synthetic recipe names from the
 * upstream game dump.
 *
 * Writes:
 *   - src/data/gas-sustain.ts  (facilitySustainDrains, vaporizerEnvs)
 *   - public/locales/<lang>/recipe.json  (merge: `vaporize_*` names)
 *
 * The model is computed by `scripts/lib/gas-sustain.ts` (see its header
 * for the modeling rules — transmuter catalysts fold into recipe inputs
 * at graph-build time; vaporizer envs become synthetic zero-output
 * recipes injected at min-run level). `extract-ids` consumes the same
 * computation to seed the `vaporize_*` recipe ids + the vaporizer
 * facility id into the enums.
 *
 * Vaporize-recipe display names are synthetic (no upstream string
 * exists): a per-locale "Gaseous Environment" template — terminology
 * verified against the game glossary (hash -8227600561657387594:
 * 气体环境/氣體環境/ガス環境/기체 환경/Газовая среда/Entorno gaseoso) —
 * composed with each locale's gas name from `ItemTable`.
 *
 * Run: `pnpm run extract:sustain`
 */
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { computeGasSustain, type GasSustainModel } from "./lib/gas-sustain";
import { readJsonWithHashIdsAsStrings, toLF, writeStable } from "./lib/io";
import { LANG_MAP, loadI18nTable, writeNameBundle } from "./lib/locales";
import { ensureDataDir, REPO_ROOT, tablePath } from "./lib/paths";

const SCRIPT_TAG = "extract-sustain";
const OUT_PATH = path.join(REPO_ROOT, "src", "data", "gas-sustain.ts");

/**
 * Per-locale vaporize-recipe name template (`{item}` = localized gas
 * name). Calculator-coined (no upstream recipe string); "Gaseous
 * Environment" wording follows the official glossary. CJK locales use
 * full-width parens per the locale style conventions.
 */
const VAPORIZE_NAME_TEMPLATE: Record<string, string> = {
  en: "Gaseous Environment ({item})",
  "zh-Hans": "气体环境（{item}）",
  "zh-Hant": "氣體環境（{item}）",
  ja: "ガス環境（{item}）",
  ko: "기체 환경 ({item})",
  ru: "Газовая среда ({item})",
  es: "Entorno gaseoso ({item})",
};

// ── data-file emitter ────────────────────────────────────────────────────────

function emitDataFile(m: GasSustainModel): string {
  const header = `// AUTO-GENERATED — do not hand-edit. Run \`pnpm run extract:sustain\` to regenerate.
//
// 1.4 gas-sustain model: the out-of-band item drains that keep
// transmuters and vaporizers running. Derived from the game data.
//
// - \`facilitySustainDrains\`: catalyst fuel burned at \`ratePerMinute\`
//   per building at 100% duty — one unit buys 60/rate seconds of
//   working time, so consumption is load-proportional (verified
//   in-game 1.4; the eager activation port is assumed throttled to the
//   duty rate). The calculator folds the charge into each recipe's
//   inputs at graph-build time (see \`src/lib/calculator.ts\`).
// - \`vaporizerEnvs\`: one synthetic zero-output recipe per gas
//   environment (\`Recipe.gasEnv\` joins on the map key). Each vaporizer
//   drains \`ratePerMinute\` of its gas, modeled ALWAYS-ON (the shared
//   aura's uptime is the union of up to machinesPerVaporizer
//   unsynchronized duty cycles ≈ 100%); vaporizer count =
//   ceil(env machines / machinesPerVaporizer) — coverage is a plan
//   option, not spatial modeling. Aura: 13×13, buildings fully inside.
//
// These recipes are NOT part of the main \`recipes\` roster (mirrors the
// Thermal Bank \`burn_*\` pattern) — the calculator injects them when
// env-gated recipes are active.

import type { Recipe } from "@/types";
import { FacilityId, ItemId, RecipeId } from "@/types/constants";

export interface SustainDrain {
  itemId: ItemId;
  /** Items/min per building at 100% duty (fuel: 1 unit = 60/rate s of work). */
  ratePerMinute: number;
}

`;

  const drainEntries = m.drains
    .map(
      (d) =>
        `  [\n    FacilityId.${idToEnumKey(d.facilityId)},\n` +
        `    { itemId: ItemId.${idToEnumKey(d.itemId)}, ratePerMinute: ${d.ratePerMinute} },\n  ],`,
    )
    .join("\n");
  const drainsBlock =
    `/** Per-facility always-on catalyst drains (transmuters). */\n` +
    `export const facilitySustainDrains: ReadonlyMap<FacilityId, SustainDrain> =\n` +
    `  new Map([\n${drainEntries}\n  ]);\n\n`;

  const vapFacility = "";

  const envEntries = m.envs
    .map((e) =>
      [
        `  [`,
        `    ${e.env},`,
        `    {`,
        `      gasItemId: ItemId.${idToEnumKey(e.gasItemId)},`,
        `      ratePerMinute: ${e.ratePerMinute},`,
        `      recipe: {`,
        `        id: RecipeId.${idToEnumKey(e.recipeId)},`,
        `        inputs: [{ itemId: ItemId.${idToEnumKey(e.gasItemId)}, amount: ${e.ratePerMinute} }],`,
        `        outputs: [],`,
        `        facilityId: FacilityId.${idToEnumKey(m.vaporizerFacilityId)},`,
        `        craftingTime: 60,`,
        `      },`,
        `    },`,
        `  ],`,
      ].join("\n"),
    )
    .join("\n");
  const envsBlock =
    `/**\n` +
    ` * Gas environments by upstream env id (\`Recipe.gasEnv\`). The synthetic\n` +
    ` * recipe consumes \`ratePerMinute\` gas per 60 s craft — one facility\n` +
    ` * count unit = one always-on vaporizer.\n` +
    ` */\n` +
    `export const vaporizerEnvs: ReadonlyMap<\n` +
    `  number,\n` +
    `  { gasItemId: ItemId; ratePerMinute: number; recipe: Recipe }\n` +
    `> = new Map([\n${envEntries}\n]);\n`;

  return header + drainsBlock + vapFacility + envsBlock;
}

// ── main ─────────────────────────────────────────────────────────────────────

interface RawItemName {
  name?: { id: string };
}

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  console.log(`[${SCRIPT_TAG}] Computing gas-sustain model…`);

  const model = computeGasSustain();

  // 1. Emit src/data/gas-sustain.ts.
  writeStable(OUT_PATH, toLF(emitDataFile(model)));

  // 2. Merge `vaporize_*` display names into recipe.json per locale.
  const itemTable = readJsonWithHashIdsAsStrings<Record<string, RawItemName>>(
    tablePath("ItemTable"),
  );
  let bundlesWritten = 0;
  for (const [appLang, gameLang] of Object.entries(LANG_MAP)) {
    const i18n = loadI18nTable(gameLang);
    const template = VAPORIZE_NAME_TEMPLATE[appLang];
    if (!i18n || !template) {
      console.warn(
        `[${SCRIPT_TAG}] Missing I18n/template for ${appLang}; skipping`,
      );
      continue;
    }
    const bundle: Record<string, string> = {};
    for (const e of model.envs) {
      const hash = itemTable[e.gasItemId]?.name?.id;
      const gasName = hash !== undefined ? i18n[hash] : undefined;
      if (typeof gasName !== "string" || gasName.length === 0) {
        console.warn(
          `[${SCRIPT_TAG}] ${appLang}: no localized name for ${e.gasItemId}; ` +
            `skipping ${e.recipeId}`,
        );
        continue;
      }
      bundle[e.recipeId] = template.replace("{item}", gasName);
    }
    const { outPath, preserved } = writeNameBundle(
      appLang,
      "recipe",
      bundle,
      true,
    );
    bundlesWritten++;
    console.log(
      `[${SCRIPT_TAG}] ${appLang.padEnd(8)} -> ${path.relative(REPO_ROOT, outPath)} (merged: ${Object.keys(bundle).length}, preserved: ${preserved})`,
    );
  }

  // Summary
  console.log("");
  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, OUT_PATH)}`);
  console.log(
    `  sustain drains:            ${model.drains.length}  (${model.drains.map((d) => `${d.facilityId}: ${d.ratePerMinute}/min ${d.itemId}`).join("; ")})`,
  );
  console.log(
    `  vaporizer envs:            ${model.envs.length}  (${model.envs.map((e) => `env${e.env}: ${e.gasItemId}`).join("; ")})`,
  );
  console.log(`  recipe.json locales merged: ${bundlesWritten}`);
}
