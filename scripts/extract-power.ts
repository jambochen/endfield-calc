/**
 * Generate the Thermal Bank power-generation data + names from the
 * upstream game dump.
 *
 * Writes:
 *   - src/data/power.ts  (powerStationFacility, powerFuels)
 *   - public/locales/<lang>/facility.json  (merge: `power_station_1` name)
 *   - public/locales/<lang>/recipe.json    (merge: `burn_*` display names)
 *
 * The model is computed by `scripts/lib/power-station.ts` (batteries-only
 * fuel filter — see its header for the ore-exclusion rationale).
 * `extract-ids` consumes the same computation to seed the facility +
 * burn-recipe ids into the enums.
 *
 * Burn-recipe display names are synthetic (no upstream string exists):
 * a per-locale "Power Generation" template — terminology verified against
 * the game glossary (hash -7228392636144364858: 发电/發電/発電/발전) —
 * composed with each locale's battery name from `ItemTable`.
 *
 * Run: `pnpm run extract:power`
 */
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { toLF, writeStable } from "./lib/io";
import { LANG_MAP, loadI18nTable, writeNameBundle } from "./lib/locales";
import {
  computePowerStation,
  type PowerStationModel,
} from "./lib/power-station";
import { ensureDataDir, REPO_ROOT } from "./lib/paths";

const SCRIPT_TAG = "extract-power";
const OUT_PATH = path.join(REPO_ROOT, "src", "data", "power.ts");

/**
 * Per-locale burn-recipe name template (`{item}` = localized battery
 * name). Calculator-coined (no upstream recipe string); "power
 * generation" wording follows the official glossary. CJK locales use
 * full-width parens per the locale style conventions.
 */
const BURN_NAME_TEMPLATE: Record<string, string> = {
  en: "Power Generation ({item})",
  "zh-Hans": "发电（{item}）",
  "zh-Hant": "發電（{item}）",
  ja: "発電（{item}）",
  ko: "발전 ({item})",
  ru: "Выработка энергии ({item})",
  es: "Generación de energía ({item})",
};

// ── data-file emitter ────────────────────────────────────────────────────────

function fmtBuffers(b: { belt: { ports: number }[]; pipe: { ports: number }[] }): string {
  const arr = (xs: { ports: number }[]) =>
    xs.length === 0 ? "[]" : `[${xs.map((x) => `{ ports: ${x.ports} }`).join(", ")}]`;
  return `{ belt: ${arr(b.belt)}, pipe: ${arr(b.pipe)} }`;
}

function emitDataFile(m: PowerStationModel): string {
  const f = m.facility;
  const header = `// AUTO-GENERATED — do not hand-edit. Run \`pnpm run extract:power\` to regenerate.
//
// Thermal Bank power generation: the \`power_station_1\` facility plus one
// zero-output "burn" recipe per battery fuel, with the out-of-band
// \`powerGeneration\` value (power output while a bank burns that fuel).
// Derived from the game data. Batteries only: the game also allows
// burning Originium Ore (50 power / 8 s) but its power density would
// suggest absurd Thermal Bank counts.
//
// A fractional bank count is a duty cycle: one bank burning a 40 s
// battery consumes 60/40 = 1.5 fuel/min and provides \`powerGeneration\`
// power continuously while fed.

import type { Facility, PowerFuel } from "@/types";
import { FacilityId, ItemId, RecipeId } from "@/types/constants";
import { facilityIconUrl, isMonochromeFacilityIcon } from "@/lib/facility-icons";

`;

  const facilityBlock =
    `export const powerStationFacility: Facility = {\n` +
    `  id: FacilityId.${idToEnumKey(f.id)},\n` +
    `  tier: ${f.tier},\n` +
    `  category: ${f.category},\n` +
    `  powerConsumption: ${f.powerConsumption},\n` +
    `  footprint: { width: ${f.footprint.width}, depth: ${f.footprint.depth} },\n` +
    `  buffersIn: ${fmtBuffers(f.buffersIn)},\n` +
    `  buffersOut: ${fmtBuffers(f.buffersOut)},\n` +
    `  domains: [],\n` +
    `};\n\n` +
    `powerStationFacility.iconUrl = facilityIconUrl(powerStationFacility.id);\n` +
    `powerStationFacility.iconIsMonochrome = isMonochromeFacilityIcon(\n` +
    `  powerStationFacility.id,\n` +
    `);\n\n`;

  const fuelEntries = m.fuels
    .map((fuel) =>
      [
        "  {",
        `    powerGeneration: ${fuel.powerGeneration},`,
        "    recipe: {",
        `      id: RecipeId.${idToEnumKey(fuel.recipeId)},`,
        `      inputs: [{ itemId: ItemId.${idToEnumKey(fuel.fuelItemId)}, amount: 1 }],`,
        "      outputs: [],",
        `      facilityId: FacilityId.${idToEnumKey(f.id)},`,
        `      craftingTime: ${fuel.burnSeconds},`,
        "    },",
        "  },",
      ].join("\n"),
    )
    .join("\n");
  const fuelsBlock =
    `/** Battery fuels the Thermal Bank can burn, cheapest-tier first. */\n` +
    `export const powerFuels: readonly PowerFuel[] = [\n${fuelEntries}\n];\n`;

  return header + facilityBlock + fuelsBlock;
}

// ── main ─────────────────────────────────────────────────────────────────────

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  console.log(`[${SCRIPT_TAG}] Computing Thermal Bank model…`);
  const m = computePowerStation();

  // 1. Data file.
  writeStable(OUT_PATH, toLF(emitDataFile(m)));

  // 2. Per-locale name merges (facility.json + recipe.json). Both use
  //    `preserveExisting` so entries owned by other extractors survive;
  //    conversely those extractors preserve ours on their re-runs.
  let bundles = 0;
  for (const [appLang, gameLang] of Object.entries(LANG_MAP)) {
    const i18n = loadI18nTable(gameLang);
    const template = BURN_NAME_TEMPLATE[appLang];
    if (!i18n || !template) {
      console.warn(`[${SCRIPT_TAG}] Missing I18n/template for ${appLang}; skipping`);
      continue;
    }

    const facilityBundle: Record<string, string> = {};
    const facName = m.facility.nameHashId ? i18n[m.facility.nameHashId] : undefined;
    if (typeof facName === "string" && facName.length > 0) {
      facilityBundle[m.facility.id] = facName;
    }
    writeNameBundle(appLang, "facility", facilityBundle, true);

    const recipeBundle: Record<string, string> = {};
    for (const fuel of m.fuels) {
      const itemName = fuel.fuelNameHashId ? i18n[fuel.fuelNameHashId] : undefined;
      if (typeof itemName !== "string" || itemName.length === 0) {
        console.warn(
          `[${SCRIPT_TAG}] ${appLang}: no name for fuel ${fuel.fuelItemId}; skipping recipe name`,
        );
        continue;
      }
      recipeBundle[fuel.recipeId] = template.replace("{item}", itemName);
    }
    writeNameBundle(appLang, "recipe", recipeBundle, true);
    bundles++;
  }

  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, OUT_PATH)}`);
  console.log(`  facility: ${m.facility.id} (tier ${m.facility.tier}, ${m.facility.footprint.width}x${m.facility.footprint.depth})`);
  for (const fuel of m.fuels) {
    console.log(
      `  ${fuel.recipeId}: ${fuel.powerGeneration} power for ${fuel.burnSeconds}s (${(60 / fuel.burnSeconds).toFixed(2)}/min per bank)`,
    );
  }
  console.log(`  locale bundles updated: ${bundles}`);
}
