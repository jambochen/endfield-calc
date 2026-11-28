/**
 * Generate `src/data/items.ts` + per-locale `item.json` files
 * (`public/locales/<lang>/item.json`) from Arknights: Endfield game data.
 *
 * Reads:
 *   - $ENDFIELD_DATA_DIR/TableCfg/ItemTable.json (rarity, name handle)
 *   - $ENDFIELD_DATA_DIR/TableCfg/I18nTextTable_<LANG>.json (per locale)
 *   - upstream FactoryMachineCraftTable + FactoryFluidConsumeTable via
 *     `computeAutoModeled()` (to derive the item set as the union of
 *     all recipe I/O)
 *   - `src/data/manual-recipes.ts` (to capture items referenced only by
 *     manual recipes — defensive; today every manual-recipe item is
 *     also in the upstream set)
 *
 * Writes:
 *   - src/data/items.ts
 *   - public/locales/<lang>/item.json
 *
 * Per-item field derivation:
 *   - `id`        — verbatim upstream id
 *   - `tier`      — `ItemTable[id].rarity` (1..5)
 *   - `isLiquid`  — `FactoryItemTable[id].phaseType === 2` (emitted only
 *                   when true). The legacy `/^item_(liquid|fluid)_/`
 *                   regex is kept as a drift cross-check warning.
 *   - `isGas`     — `FactoryItemTable[id].phaseType === 4` (1.4+, emitted
 *                   only when true). Gas travels through pipes like
 *                   liquid but is a node-capped raw (see raw-caps).
 *   - `asTarget`  — `false` iff `/^item_fbottle_/.test(id)` (emitted only
 *                   when false). Verified empirically: every `asTarget:
 *                   false` entry in the current `items.ts` matches the
 *                   `item_fbottle_*` prefix and vice versa (67/67).
 *
 * Items are emitted in game depot order (`ItemTable` `sortId1` DESC,
 * `sortId2` ASC, id ASC as tiebreaker) — raws/plants first, then
 * intermediates, products, event items. The `items` array order is
 * load-bearing for the UI: the Add Target dialog renders it verbatim
 * (no sort of its own). Locale `item.json` key order is unaffected
 * (`writeNameBundle` sorts keys alphabetically).
 *
 * Run: `pnpm run extract:items`
 */
import { existsSync } from "node:fs";
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { readJsonWithHashIdsAsStrings, toLF, writeStable } from "./lib/io";
import { LANG_MAP, loadI18nTable, writeNameBundle } from "./lib/locales";
import { computeManualSeed } from "./lib/manual";
import { computeAutoModeled } from "./lib/modeled-sets";
import { ensureDataDir, REPO_ROOT, tablePath } from "./lib/paths";
import { getPhaseMap, PHASE_GAS, PHASE_LIQUID } from "./lib/phase";

const SCRIPT_TAG = "extract-items";
const OUT_PATH = path.join(REPO_ROOT, "src", "data", "items.ts");

// ---------------------------------------------------------------------------
// Field derivation
// ---------------------------------------------------------------------------

/** Legacy naming heuristic — retained only as a drift cross-check. */
function isLiquidByPrefix(id: string): boolean {
  return /^item_(liquid|fluid)_/.test(id);
}

/**
 * `asTarget: false` ⟺ `item_fbottle_*`. Verified empirically against
 * the current `items.ts`: every `asTarget: false` row matches this
 * prefix, and every `item_fbottle_*` row has `asTarget: false`
 * (67/67 mapping, zero exceptions). Future drift would need updating
 * this rule + the spot-check; CI doesn't enforce it today.
 */
function isHiddenFromTargets(id: string): boolean {
  return /^item_fbottle_/.test(id);
}

interface RawItem {
  rarity?: number;
  name?: { id: string };
  sortId1?: number;
  sortId2?: number;
}

interface ItemRecord {
  id: string;
  tier: number;
  isLiquid?: boolean;
  isGas?: boolean;
  asTarget?: false;
}

// ---------------------------------------------------------------------------
// Emit
// ---------------------------------------------------------------------------

function fmtItem(item: ItemRecord): string {
  const props: string[] = [
    `id: ItemId.${idToEnumKey(item.id)}`,
    `tier: ${item.tier}`,
  ];
  if (item.isLiquid) props.push("isLiquid: true");
  if (item.isGas) props.push("isGas: true");
  if (item.asTarget === false) props.push("asTarget: false");

  const single = `  { ${props.join(", ")} },`;
  if (single.length <= 80) return single;
  const multi = props.map((p) => `    ${p},`).join("\n");
  return `  {\n${multi}\n  },`;
}

function emitDataFile(items: ItemRecord[]): string {
  const header = `import type { Item } from "../types";
import { ItemId } from "../types/constants";

export const items: Item[] = [
`;
  const body = items.map(fmtItem).join("\n") + "\n";
  const missingIcons = items
    .filter(({ id }) => !existsSync(path.join(REPO_ROOT, "public", "images", "items", `${id}.png`)))
    .map(({ id }) => `  ItemId.${idToEnumKey(id)},`)
    .join("\n");
  const iconGuard = missingIcons ? `  if (itemsWithoutIcons.has(item.id)) return;\n` : "";
  const missingIconBlock = missingIcons
    ? `const itemsWithoutIcons = new Set<ItemId>([\n${missingIcons}\n]);\n\n`
    : "";
  const footer = `];

${missingIconBlock}items.forEach((item) => {
${iconGuard}  item.iconUrl = \`\${import.meta.env.BASE_URL}images/items/\${item.id}.png\`;
});
`;
  return header + body + footer;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  console.log(`[${SCRIPT_TAG}] Computing item set…`);

  // 1. Compute item set: union of auto-recipe I/O + manual-recipe items.
  //    The sentinel `__multi_target__` lives in the ItemId enum (added
  //    by extract-ids) but is NOT a real game item — exclude from
  //    `items.ts`.
  const auto = computeAutoModeled();
  const manual = computeManualSeed();
  const itemIds = new Set<string>(auto.autoItemIds);
  for (const id of manual.itemIds) {
    if (id.startsWith("__")) continue; // skip sentinels
    itemIds.add(id);
  }

  // 2. Load ItemTable for tier (rarity) + name hash, with hash-aware
  //    parsing so `name.id` survives JS number precision.
  const itemTable = readJsonWithHashIdsAsStrings<Record<string, RawItem>>(
    tablePath("ItemTable"),
  );

  const phaseMap = getPhaseMap();
  const items: ItemRecord[] = [];
  const nameHashById = new Map<string, string>();
  const depotSortById = new Map<string, readonly [number, number]>();
  const missingTier: string[] = [];
  const phaseDrift: string[] = [];
  for (const id of itemIds) {
    const raw = itemTable[id];
    const tier = raw?.rarity ?? 0;
    if (tier === 0) missingTier.push(id);
    const item: ItemRecord = { id, tier };
    const phase = phaseMap.get(id);
    if (phase === PHASE_LIQUID) item.isLiquid = true;
    if (phase === PHASE_GAS) item.isGas = true;
    // Drift cross-check: the legacy prefix heuristic and phaseType must
    // agree on liquids (gas ids are expected to fail the old regex).
    if (isLiquidByPrefix(id) !== (phase === PHASE_LIQUID)) {
      phaseDrift.push(`${id} (phaseType=${phase ?? "?"})`);
    }
    if (isHiddenFromTargets(id)) item.asTarget = false;
    items.push(item);
    depotSortById.set(id, [raw?.sortId1 ?? 0, raw?.sortId2 ?? 0]);
    const handle = raw?.name;
    if (handle && typeof handle.id === "string") nameHashById.set(id, handle.id);
  }

  // Game depot order: sortId1 DESC (raws -80 … event items -83),
  // sortId2 ASC within a group, id ASC as deterministic tiebreaker.
  // This is the order the Add Target dialog displays verbatim.
  items.sort((a, b) => {
    const [a1, a2] = depotSortById.get(a.id)!;
    const [b1, b2] = depotSortById.get(b.id)!;
    if (a1 !== b1) return b1 - a1;
    if (a2 !== b2) return a2 - b2;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // 3. Emit src/data/items.ts.
  writeStable(OUT_PATH, toLF(emitDataFile(items)));

  // 4. Emit public/locales/<lang>/item.json per locale.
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
    for (const item of items) {
      const hash = nameHashById.get(item.id);
      if (!hash) {
        missing++;
        continue;
      }
      const name = i18n[hash];
      if (typeof name === "string" && name.length > 0) {
        bundle[item.id] = name;
        resolved++;
      } else {
        missing++;
      }
    }
    const { outPath, preserved } = writeNameBundle(
      appLang,
      "item",
      bundle,
      true,
    );
    bundlesWritten++;
    console.log(
      `[${SCRIPT_TAG}] ${appLang.padEnd(8)} -> ${path.relative(REPO_ROOT, outPath)} (resolved: ${resolved}, missing: ${missing}, preserved: ${preserved})`,
    );
  }

  // Summary
  const liquids = items.filter((i) => i.isLiquid).length;
  const gases = items.filter((i) => i.isGas).length;
  const hiddenTargets = items.filter((i) => i.asTarget === false).length;
  console.log("");
  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, OUT_PATH)}`);
  console.log(`  items emitted:                     ${items.length}`);
  console.log(`    with isLiquid: true:             ${liquids}`);
  console.log(`    with isGas: true:                ${gases}`);
  console.log(`    with asTarget: false (fbottle):  ${hiddenTargets}`);
  console.log(`  item.json locales written:         ${bundlesWritten}`);
  if (missingTier.length > 0) {
    console.log(`  WARNING: ${missingTier.length} item(s) missing tier:`);
    for (const id of missingTier) console.log(`    - ${id}`);
  }
  if (phaseDrift.length > 0) {
    console.log(
      `  WARNING: ${phaseDrift.length} item(s) where the legacy liquid-prefix ` +
        `heuristic disagrees with phaseType:`,
    );
    for (const id of phaseDrift) console.log(`    - ${id}`);
  }
}
