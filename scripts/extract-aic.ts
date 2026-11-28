/**
 * Extract AIC Plan data from Arknights: Endfield game data.
 *
 * The in-game "AIC Plan" UI corresponds to the Settlement Tech Tree
 * (upstream tables prefixed `FacSTT*`). This script reads those tables,
 * applies a "lean" filter (drops nodes that don't affect calc-modelled
 * facilities), and emits two artefacts:
 *
 *   - `src/data/aic-plans.ts` — typed structural data (groups, layers,
 *     nodes, base caps, recipesByTech). Loaded directly by the runtime.
 *   - `public/locales/{lang}/aic.json` — i18n strings for groups, layers
 *     and node names/descriptions, one file per supported locale.
 *
 * The "lean" filter retains only nodes whose action ultimately affects a
 * `FacilityId` we model:
 *
 *   - **Facility unlocks** → `unlock` kind. Sourced from
 *     `MachineId2MachineTechIdTable.json` (machine-map-first), which is
 *     authoritative regardless of `action.actionType`. Most facility-
 *     unlock nodes have `actionType: 501`, but one node
 *     (`tech_jinlong_1_xiranite_oven_1`, Forge of the Sky in Wuling AIC I)
 *     has `actionType: 0` due to a data-side anomaly; honouring the
 *     machine-map absorbs the inconsistency. The node still grants
 *     `item_bp_xiranite_oven_1` and has `alreadyUnlock: true`, so the
 *     game behaves correctly — only the action shape is malformed.
 *   - `actionType: 3005` (mode unlock)   → `modeUnlock` kind, kept when
 *     the parameter facilityId is known.
 *   - `actionType: 5123` (cap raise)     → `capRaise` kind, kept when the
 *     parameter facilityId is known.
 *
 * **Hybrid cap-raise detection**: some techs (notably
 * `tech_jinlong_3_xiranite_enr_formula`, in-game "Expansion and Heavy
 * Xiranite") have `actionType: 501` with a recipe-id parameter (not an
 * `item_bp_*` blueprint) AND grant an `item_factech_*_amount_*` milestone
 * item via `unlockReward`. The cap delta isn't in a numeric field; only
 * the localized `desc` text states "+N". For these we:
 *   1. Detect via the unlockReward item pattern
 *   2. Parse the English `desc.id` resolution for a `+N` digit
 *   3. Synthesise a `capRaise` action with that delta
 *   4. Override the node's display name to the milestone item's name (e.g.
 *      "Forge Expansion III" instead of the tech's own "Expansion and
 *      Heavy Xiranite")
 *
 * As a self-consistency check, the same `+N` regex runs on every explicit
 * `actionType: 5123` tech and asserts agreement with the numeric delta.
 *
 * Everything else (UI feature unlocks 2004, power-related 5119/5120/5121,
 * default-action-0 nodes, battle/decor/marker/travel/storage etc.) is
 * dropped. preNodes that point at dropped nodes are transitively re-pointed
 * through the dropped node's own kept transitive prereqs, so the surfaced
 * DAG stays connected.
 *
 * **Title Case normalisation** is applied to layer names at extraction
 * time. The upstream i18n table has inconsistent casing
 * (`"WULING AIC I"` vs `"Wuling AIC III"`); we normalise layer names but
 * leave group names untouched (per design choice — group headers retain
 * their all-caps style as a visual accent).
 *
 * **`recipesByTech` map** is also emitted: for every kept node, the list
 * of recipe ids the tech grants. Sourced by joining `FactoryMachineCraftTable`
 * recipes (via their `formulaGroupId` = `group_<facility>_<mode>`) against
 * each node's action kind. Consumed by the info-tooltip in `AicNodeRow`.
 *
 * Run: `pnpm run extract:aic`
 *
 * Hash IDs (`name.id`, `desc.id`, …) are 64-bit signed integers that
 * exceed `Number.MAX_SAFE_INTEGER`. We side-step JS number precision the
 * same way other extract scripts do — quote them with a regex pre-pass
 * before `JSON.parse` (centralised in `lib/io.ts`).
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { computeFactoryDomains, type FactoryDomain } from "./lib/domains";
import { readJson, readJsonWithHashIdsAsStrings, toLF } from "./lib/io";
import { LANG_MAP } from "./lib/locales";
import { DATA_DIR, DEFAULT_DATA_DIR, REPO_ROOT } from "./lib/paths";

const SCRIPT_TAG = "extract-aic";

/**
 * FacilityIds the calculator currently models. Mirrors
 * `src/types/constants.ts:FacilityId`. Kept as a literal set here so the
 * extraction script can run standalone (no Vite alias resolution).
 */
const KNOWN_FACILITY_IDS = new Set<string>([
  "component_mc_1",
  "dismantler_1",
  "filling_powder_mc_1",
  "furnance_1",
  "gas_pump_1",
  "gas_reactor_1",
  "grinder_1",
  "liquid_cleaner_1",
  "liquid_purifier_1",
  "loader_1",
  "mix_pool_1",
  "mix_pool_2",
  "planter_1",
  "pump_1",
  "pump_2",
  "seedcollector_1",
  "shaper_1",
  "thickener_1",
  "tools_assebling_mc_1",
  "transmuter_1",
  "transmuter_2",
  "unloader_1",
  "vaporizer_1",
  "winder_1",
  "xiranite_oven_1",
  // NOT gas_storager_1 — pure storage, unmodeled by the calculator.
]);

/**
 * Compressed-id aliases used in `item_port_*` keys.
 * Map the bare suffix (after stripping `item_port_`) → full FacilityId.
 */
const FACILITY_ALIAS: Record<string, string> = {
  seedcol_1: "seedcollector_1",
  tools_asm_mc_1: "tools_assebling_mc_1",
  cmpt_mc_1: "component_mc_1",
  filling_pd_mc_1: "filling_powder_mc_1",
  // 1.4 transmuters: port items are `item_port_phase_trans_*`.
  phase_trans_1: "transmuter_1",
  phase_trans_2: "transmuter_2",
};

function resolveFacilityFromItemPort(itemPortId: string): string | null {
  const m = /^item_port_(.+)$/.exec(itemPortId);
  if (!m) return null;
  const tail = m[1];
  if (KNOWN_FACILITY_IDS.has(tail)) return tail;
  if (FACILITY_ALIAS[tail]) return FACILITY_ALIAS[tail];
  return null;
}

/**
 * Title Case helper for normalising upstream all-caps layer names.
 * Preserves all-upper tokens ≤3 chars (catches "AIC") and roman-numeral
 * tokens (`I`, `II`, `III`, `IV`, `V` etc.). Other words are lowercased
 * with the first letter capitalised.
 *
 * Operates only on strings that are entirely uppercase Latin letters,
 * digits, and whitespace — otherwise returns the input unchanged. This
 * keeps CJK / Cyrillic / mixed-case strings safe.
 *
 * - `"WULING AIC I"`     → `"Wuling AIC I"`
 * - `"BASIC AIC PLAN"`   → `"Basic AIC Plan"` (preserved for completeness;
 *   only invoked on layer names by current callers)
 * - `"Wuling AIC III"`   → unchanged (already mixed-case)
 * - `"金龙AIC计划"`       → unchanged (non-Latin)
 */
function titleCaseIfAllCaps(input: string): string {
  if (!input) return input;
  // Must be all uppercase Latin + digits + whitespace — and contain at
  // least one A-Z so all-digit / empty strings are skipped.
  if (!/^[A-Z0-9\s]+$/.test(input)) return input;
  if (!/[A-Z]/.test(input)) return input;
  return input
    .split(/(\s+)/)
    .map((token) => {
      if (/^\s+$/.test(token)) return token;
      // Preserve short upper-case tokens (acronyms like "AIC") and roman numerals.
      if (token.length <= 3) return token;
      if (/^[IVX]+$/.test(token)) return token;
      return token.charAt(0) + token.slice(1).toLowerCase();
    })
    .join("");
}

/**
 * Parse the first `+N` integer from a localized description that's been
 * mark-up stripped via `/<@[^>]+>|<\/>/g`. Returns null if no `+N` found.
 *
 * Used for the III-style hybrid cap-raise (where the delta is only in
 * the desc text, not in `action.parameters[2]`) and as a self-consistency
 * check against the explicit cap-raise techs' numeric deltas.
 */
function parseDeltaFromDesc(desc: string): number | null {
  if (!desc) return null;
  // Strip game markup like <@tech.key>+4</> → +4
  const stripped = desc.replace(/<@[^>]+>|<\/>/g, "");
  const m = /\+(\d+)/.exec(stripped);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n)) return null;
  return n;
}

// `readJson` and `readJsonWithHashIdsAsStrings` are imported from
// `./lib/io` — see header. Generic-typed callers below use the lib's
// `<T>` parameter directly; no local `RawJson` alias needed.

// ── Extraction types ───────────────────────────────────────────────────────

type LocHandle = { id: string; text: string };

type RawNodeParam = {
  realType: number;
  valueBoolList: unknown;
  valueFloatList: number[] | null;
  valueIntList: number[] | null;
  valueStringList: string[] | null;
  valueType: number;
  valueVector3: unknown;
};

type RawNodeAction = {
  actionId: string;
  actionType: number;
  parameters: RawNodeParam[];
};

type UnlockRewardEntry = {
  count: number;
  itemId: string;
};

type RawNode = {
  techId: string;
  groupId: string;
  layer: string;
  preNode: string[];
  alreadyUnlock: boolean;
  action: RawNodeAction;
  unlockReward: UnlockRewardEntry[];
  name: LocHandle;
  desc: LocHandle;
};

type RawLayer = {
  layerId: string;
  groupId: string;
  order: number;
  name: LocHandle;
};

type RawGroup = {
  groupId: string;
  domainId: string;
  groupName: LocHandle;
  desc: LocHandle;
};

type RawFacilityBaseCap = {
  facilityId: string;
  domainId: string;
  base: number;
};

type ResolvedAction =
  | { kind: "unlock"; facilityId: string }
  | { kind: "modeUnlock"; facilityId: string; modeName: string }
  | {
      kind: "capRaise";
      facilityId: string;
      domainId: string;
      delta: number;
    };

/**
 * Build `techId → FacilityId[]` map from `MachineId2MachineTechIdTable.json`.
 * One tech may unlock multiple facilities (e.g. `tech_tundra_2_field_1`
 * grants both `loader_1` and `unloader_1`).
 * Only keys with the `item_port_` prefix are considered facility unlocks;
 * bare facility-id keys are mode unlocks handled separately via action 3005.
 */
function loadFacilityUnlocksByTech(
  tableCfg: string,
): Map<string, string[]> {
  const file = readJson(
    path.join(tableCfg, "MachineId2MachineTechIdTable.json"),
  );
  const out = new Map<string, string[]>();
  for (const [machineKey, entry] of Object.entries(file)) {
    const facilityId = resolveFacilityFromItemPort(machineKey);
    if (!facilityId) continue;
    const e = entry as Record<string, unknown>;
    const techId = e.techId as string;
    if (!techId) continue;
    const existing = out.get(techId) ?? [];
    if (!existing.includes(facilityId)) existing.push(facilityId);
    out.set(techId, existing);
  }
  return out;
}

type ExtractedNode = {
  techId: string;
  groupId: string;
  layerId: string;
  preNodes: string[];
  alreadyUnlocked: boolean;
  action: ResolvedAction;
  /**
   * Additional facilities a multi-facility unlock node unlocks (besides
   * `action.facilityId`). Always empty for mode-unlock and cap-raise nodes.
   * Example: Depot Bus tech grants both `loader_1` (primary) and
   * `unloader_1` (additional).
   */
  additionalFacilities?: string[];
  /**
   * Recipes this tech grants. Resolved during extraction from
   * FactoryMachineCraftTable joins:
   *
   * - `unlock`: recipes for primary + additional facilities, normal mode
   * - `modeUnlock`: recipes for the facility matching the unlocked mode
   * - `capRaise`: usually empty; non-empty for hybrid techs (e.g. the
   *   Forge Expansion III tech also unlocks the Heavy Xiranite recipe)
   *
   * Surfaced in the info-tooltip of `AicNodeRow`.
   */
  recipeIds: string[];
  /**
   * Localization handle for the primary display name.
   *
   * Hybrid cap-raise techs (where the original tech name is misleading,
   * e.g. "Expansion and Heavy Xiranite") may override this with the
   * milestone item's name handle ("Forge Expansion III").
   */
  name: LocHandle;
  /**
   * Localization handle for the description. Always sourced from the tech
   * node itself; the milestone item override only swaps the name.
   */
  desc: LocHandle;
};

// ── Resolution helpers ─────────────────────────────────────────────────────

function paramString(p: RawNodeParam): string | null {
  if (!p.valueStringList || p.valueStringList.length === 0) return null;
  return p.valueStringList[0];
}

function paramInt(p: RawNodeParam): number | null {
  if (p.valueIntList && p.valueIntList.length > 0) return p.valueIntList[0];
  if (p.valueFloatList && p.valueFloatList.length > 0)
    return Math.round(p.valueFloatList[0]);
  return null;
}

/**
 * Resolve a tech's action into one or more `ResolvedAction` entries.
 *
 * **Facility unlocks** (`unlock` kind) are sourced from `unlocksByTech`
 * (built from `MachineId2MachineTechIdTable.json`) regardless of the
 * upstream `action.actionType`. The machine-id table is authoritative
 * because:
 *   - The blueprint name in the action parameter is sometimes prefixed
 *     (`item_bp_liquid_dismantler_1` for the plain `dismantler_1`
 *     facility) — relying on it would require additional aliasing.
 *   - One tech may grant several facilities (e.g. Depot Bus →
 *     `loader_1` + `unloader_1`); the machine-id table enumerates
 *     these as separate `item_port_*` entries.
 *   - Some unlock nodes have upstream data anomalies. Specifically
 *     `tech_jinlong_1_xiranite_oven_1` (Forge of the Sky, Wuling AIC I)
 *     has `actionType: 0` and an empty `actionId`, while every other
 *     facility-unlock tech uses `actionType: 501`. The tech is real
 *     in-game (visible in Wuling AIC I, default-granted via
 *     `alreadyUnlock: true`); only the action shape is malformed.
 *     Honouring the machine-id table absorbs this anomaly so the model
 *     stays faithful to in-game UI.
 *
 * Actions `3005` (mode unlock) and `5123` (cap raise) have no
 * machine-id-table counterpart and must be classified via actionType.
 */
function resolveActions(
  techId: string,
  action: RawNodeAction,
  unlocksByTech: Map<string, string[]>,
): ResolvedAction[] {
  const machineMapFacilities = unlocksByTech.get(techId) ?? [];
  if (machineMapFacilities.length > 0) {
    return machineMapFacilities.map((facilityId) => ({
      kind: "unlock" as const,
      facilityId,
    }));
  }
  switch (action.actionType) {
    case 3005: {
      const modeName = paramString(action.parameters[0]);
      const facilityId = paramString(action.parameters[1]);
      if (!modeName || !facilityId) return [];
      if (!KNOWN_FACILITY_IDS.has(facilityId)) return [];
      return [{ kind: "modeUnlock", facilityId, modeName }];
    }
    case 5123: {
      const domainId = paramString(action.parameters[0]);
      const facilityId = paramString(action.parameters[1]);
      const delta = paramInt(action.parameters[2]);
      if (!domainId || !facilityId || delta === null) return [];
      if (!KNOWN_FACILITY_IDS.has(facilityId)) return [];
      return [{ kind: "capRaise", facilityId, domainId, delta }];
    }
    default:
      // 0 (no-op without machine-map entry), 2004 (FacPipe/FacConveyor
      // UI tokens), 5119 (mix slot unlock — not modelled), 5120 / 5121
      // (power), 501 without machine-map entry, or anything else.
      return [];
  }
}

// ── Pipeline ───────────────────────────────────────────────────────────────

function loadGroups(tableCfg: string): RawGroup[] {
  const file = readJsonWithHashIdsAsStrings(
    path.join(tableCfg, "FacSTTGroupTable.json"),
  );
  const out: RawGroup[] = [];
  for (const [, entry] of Object.entries(file)) {
    const e = entry as Record<string, unknown>;
    out.push({
      groupId: e.groupId as string,
      domainId: e.domainId as string,
      groupName: e.groupName as LocHandle,
      desc: e.desc as LocHandle,
    });
  }
  return out;
}

function loadLayers(tableCfg: string): RawLayer[] {
  const file = readJsonWithHashIdsAsStrings(
    path.join(tableCfg, "FacSTTLayerTable.json"),
  );
  const out: RawLayer[] = [];
  for (const [, entry] of Object.entries(file)) {
    const e = entry as Record<string, unknown>;
    out.push({
      layerId: e.layerId as string,
      groupId: e.groupId as string,
      order: e.order as number,
      name: e.name as LocHandle,
    });
  }
  return out;
}

function loadNodes(tableCfg: string): RawNode[] {
  const file = readJsonWithHashIdsAsStrings(
    path.join(tableCfg, "FacSTTNodeTable.json"),
  );
  const out: RawNode[] = [];
  for (const [, entry] of Object.entries(file)) {
    const e = entry as Record<string, unknown>;
    out.push({
      techId: e.techId as string,
      groupId: e.groupId as string,
      layer: e.layer as string,
      preNode: ((e.preNode as string[]) ?? []).slice(),
      alreadyUnlock: Boolean(e.alreadyUnlock),
      action: e.action as RawNodeAction,
      unlockReward: ((e.unlockReward as UnlockRewardEntry[]) ?? []).slice(),
      name: e.name as LocHandle,
      desc: e.desc as LocHandle,
    });
  }
  return out;
}

/**
 * Load `(facility, mode) → recipeIds[]` map from FactoryMachineCraftTable.
 * Mode is derived from `formulaGroupId` (pattern `group_<facility>_<mode>`).
 *
 * Some recipes' formulaGroupIds don't follow the per-facility pattern (e.g.
 * `group_component_normal` covers `component_mc_1`, with the facility part
 * abbreviated). For those, we use the `machineId` field as the authoritative
 * facility and parse only the trailing `_normal` / `_liquid` suffix as the mode.
 */
function loadRecipesByFacilityMode(
  tableCfg: string,
): Map<string, Map<string, string[]>> {
  const file = readJson(
    path.join(tableCfg, "FactoryMachineCraftTable.json"),
  );
  const out = new Map<string, Map<string, string[]>>();
  for (const [recipeId, entry] of Object.entries(file)) {
    const e = entry as Record<string, unknown>;
    const machineId = e.machineId as string;
    const formulaGroupId = e.formulaGroupId as string;
    if (!machineId || !formulaGroupId) continue;
    if (!KNOWN_FACILITY_IDS.has(machineId)) continue;
    // Trailing token after the last underscore is the mode (normal / liquid / ...)
    const lastUnderscore = formulaGroupId.lastIndexOf("_");
    if (lastUnderscore === -1) continue;
    const mode = formulaGroupId.slice(lastUnderscore + 1);
    if (!mode) continue;
    let byMode = out.get(machineId);
    if (!byMode) {
      byMode = new Map();
      out.set(machineId, byMode);
    }
    let bucket = byMode.get(mode);
    if (!bucket) {
      bucket = [];
      byMode.set(mode, bucket);
    }
    bucket.push(recipeId);
  }
  return out;
}

/**
 * Item-id stem ↔ (facility, domain) mapping for milestone-item
 * cap-raises that aren't covered by explicit `actionType: 5123` actions.
 *
 * Currently only Forge Expansion III falls in this category — its tech
 * (`tech_jinlong_3_xiranite_enr_formula`) grants `item_factech_wuling_oven_amount_3`
 * with the +N delta only described in the tech's `desc` text.
 *
 * The matching regex captures the item-id stem (before the trailing
 * `_<number>`); we infer the facility + domain from the stem.
 */
const MILESTONE_ITEM_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  facilityId: string;
  domainId: string;
}> = [
  {
    pattern: /^item_factech_wuling_oven_amount_\d+$/,
    facilityId: "xiranite_oven_1",
    domainId: "domain_2",
  },
];

function matchMilestoneItem(
  itemId: string,
): { facilityId: string; domainId: string } | null {
  for (const { pattern, facilityId, domainId } of MILESTONE_ITEM_PATTERNS) {
    if (pattern.test(itemId)) return { facilityId, domainId };
  }
  return null;
}

// Factory domains are read via the shared `computeFactoryDomains()`
// (`scripts/lib/domains.ts`) — the same `facTechPackageId`-matches-an-AIC-
// group filter, now the single source feeding both the `DomainId` enum
// (extract-ids) and this registry. See `FactoryDomain`.

function loadFacilityBaseCaps(tableCfg: string): RawFacilityBaseCap[] {
  const file = readJson(
    path.join(tableCfg, "FactoryBuildingTable.json"),
  );
  const out: RawFacilityBaseCap[] = [];
  for (const [buildingId, entry] of Object.entries(file)) {
    if (!KNOWN_FACILITY_IDS.has(buildingId)) continue;
    const e = entry as Record<string, unknown>;
    const placeDomains = (e.placeDomains as string[]) ?? [];
    const limitCnt = (e.placeDomainLimitCnt as number[]) ?? [];
    for (let i = 0; i < placeDomains.length; i++) {
      const domainId = placeDomains[i];
      const base = limitCnt[i];
      if (typeof base !== "number" || base <= 0) continue;
      out.push({ facilityId: buildingId, domainId, base });
    }
  }
  return out;
}

/**
 * Transitively re-point a node's preNode list through dropped nodes.
 * For each preNode id, if it's kept, include directly; otherwise replace
 * with the dropped node's own kept transitive prereqs.
 */
function rebuildPreNodes(
  kept: Map<string, RawNode>,
  allRaw: Map<string, RawNode>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();

  function transitiveKeptPrereqs(id: string, seen: Set<string>): string[] {
    if (seen.has(id)) return [];
    seen.add(id);
    if (kept.has(id)) return [id];
    const raw = allRaw.get(id);
    if (!raw) return [];
    const collected: string[] = [];
    for (const p of raw.preNode) {
      collected.push(...transitiveKeptPrereqs(p, seen));
    }
    return collected;
  }

  for (const node of kept.values()) {
    const collected: string[] = [];
    for (const p of node.preNode) {
      if (kept.has(p)) {
        collected.push(p);
      } else {
        // Recurse — replace dropped prereq with its kept transitive prereqs.
        const seen = new Set<string>();
        collected.push(...transitiveKeptPrereqs(p, seen));
      }
    }
    // Dedupe preserving insertion order.
    const seen = new Set<string>();
    const deduped = collected.filter((x) => {
      if (seen.has(x)) return false;
      seen.add(x);
      return true;
    });
    out.set(node.techId, deduped);
  }

  return out;
}

/**
 * Self-consistency check: for every tech with `actionType: 5123`, parse the
 * `+N` digit from its English description and assert it matches the numeric
 * `parameters[2].valueIntList[0]` delta. Logs a warning per mismatch.
 *
 * This guards against drift in the upstream desc strings — if a future patch
 * renumbers a Forge Expansion, our hybrid-cap-raise heuristic (which relies
 * on the same regex) would silently miscount. Loud warnings here make that
 * a build-time signal rather than a runtime bug.
 */
function selfCheckExplicitCapRaises(
  rawNodes: RawNode[],
  enI18n: Record<string, string>,
): void {
  for (const node of rawNodes) {
    if (node.action.actionType !== 5123) continue;
    const numericDelta = paramInt(node.action.parameters[2]);
    const descText = enI18n[node.desc.id] ?? "";
    const parsedDelta = parseDeltaFromDesc(descText);
    if (numericDelta !== null && parsedDelta !== null && numericDelta !== parsedDelta) {
      console.warn(
        `[extract-aic] WARN: cap-raise delta mismatch on ${node.techId}: ` +
          `numeric=${numericDelta}, parsed-from-desc=${parsedDelta}. ` +
          `desc="${descText}"`,
      );
    } else if (numericDelta !== null && parsedDelta === null) {
      console.warn(
        `[extract-aic] WARN: cap-raise ${node.techId} numeric delta=${numericDelta} ` +
          `but desc has no +N pattern. desc="${descText}"`,
      );
    }
  }
}

/**
 * Find hybrid cap-raise techs — those where the `action` field is NOT
 * actionType 5123 but the `unlockReward` includes an `item_factech_*_amount_*`
 * milestone item. Returns one synthesised capRaise action per such tech,
 * keyed by tech id.
 *
 * The delta is parsed from the tech's own English `desc.id` (resolved
 * via the EN i18n table). Mapping back to (facility, domain) uses
 * `MILESTONE_ITEM_PATTERNS`.
 */
function findHybridCapRaises(
  rawNodes: RawNode[],
  enI18n: Record<string, string>,
): Map<string, { action: ResolvedAction; nameOverride: LocHandle }> {
  const out = new Map<
    string,
    { action: ResolvedAction; nameOverride: LocHandle }
  >();

  for (const node of rawNodes) {
    if (node.action.actionType === 5123) continue;
    if (!node.unlockReward || node.unlockReward.length === 0) continue;

    for (const reward of node.unlockReward) {
      const match = matchMilestoneItem(reward.itemId);
      if (!match) continue;

      const descText = enI18n[node.desc.id] ?? "";
      const delta = parseDeltaFromDesc(descText);
      if (delta === null) {
        console.warn(
          `[extract-aic] WARN: hybrid cap-raise tech ${node.techId} grants ` +
            `${reward.itemId} but its desc has no +N pattern. desc="${descText}"`,
        );
        continue;
      }

      out.set(node.techId, {
        action: {
          kind: "capRaise",
          facilityId: match.facilityId,
          domainId: match.domainId,
          delta,
        },
        // The milestone item's name handle becomes the row label.
        // ItemTable lookups happen in `main` to keep this helper pure.
        nameOverride: { id: reward.itemId, text: "" },
      });
      break; // one milestone item per tech is enough
    }
  }
  return out;
}

/**
 * Resolve recipe ids per kept node. See `ExtractedNode.recipeIds` doc.
 *
 * `rawAction` is the tech's original `action` field — used for hybrid
 * cap-raises where the original action is a recipe-unlock 501 but the
 * surfaced kind is `capRaise`.
 */
function resolveRecipeIds(
  action: ResolvedAction,
  additionalFacilities: string[],
  rawAction: RawNodeAction,
  recipesByFacilityMode: Map<string, Map<string, string[]>>,
  gatedModesByFacility: Map<string, Set<string>>,
  gatedRecipesByFacility: Map<string, Set<string>>,
  knownRecipes: Set<string>,
): string[] {
  const out = new Set<string>();

  if (action.kind === "unlock") {
    // Primary + additional facilities. Include recipes from every mode
    // that ISN'T gated by a separate `modeUnlock` tech AND isn't
    // gated by a separate recipe-specific tech. This handles:
    //   - Facilities with both `_normal` and `_liquid` modes where the
    //     liquid side has its own mode-unlock tech (Furnace, Filling
    //     Powder MC, Planter): only `_normal` survives the gated-modes
    //     filter and is attached to the facility-unlock tech.
    //   - Fluid-only facilities with no mode-unlock tech (Reactor
    //     Crucible, Expanded Crucible, Separating Unit, Water Treatment
    //     Unit, Purification Unit): their `_liquid` recipes are attached
    //     to the facility-unlock tech because nothing else gates them.
    //   - Recipes gated by their own recipe-specific 501 tech (e.g.
    //     `xiranite_oven_xiranite_enr_powder_1` under
    //     `tech_jinlong_3_xiranite_enr_formula`): excluded here so the
    //     specific tech is the sole owner of the recipe in the tooltip.
    const facilities = [action.facilityId, ...additionalFacilities];
    for (const fid of facilities) {
      const byMode = recipesByFacilityMode.get(fid);
      if (!byMode) continue;
      const gatedModes = gatedModesByFacility.get(fid) ?? new Set<string>();
      const gatedRecipes =
        gatedRecipesByFacility.get(fid) ?? new Set<string>();
      for (const [mode, recipes] of byMode) {
        if (gatedModes.has(mode)) continue;
        for (const r of recipes) {
          if (gatedRecipes.has(r)) continue;
          out.add(r);
        }
      }
    }
  } else if (action.kind === "modeUnlock") {
    const byMode = recipesByFacilityMode.get(action.facilityId);
    if (byMode) {
      for (const r of byMode.get(action.modeName) ?? []) out.add(r);
    }
  }
  // For `capRaise`, the action itself adds no recipes. But hybrid techs
  // (cap-raise kind synthesised from a recipe-unlock 501) carry the recipe
  // id in their original `rawAction.parameters[0]`. Surface it if known.
  if (rawAction.actionType === 501) {
    const param = paramString(rawAction.parameters[0]);
    if (param && knownRecipes.has(param)) {
      out.add(param);
    }
  }

  return Array.from(out).sort();
}

/**
 * Build a `facilityId → Set<modeName>` map of modes that are gated by a
 * separate `modeUnlock` tech (upstream `actionType: 3005`). Used by
 * `resolveRecipeIds` to determine which modes' recipes belong to the
 * facility-unlock tech vs. a mode-unlock tech.
 *
 * Today this covers Furnace's liquid mode (`tech_jinlong_2_furnance_mode_1`),
 * Filling Powder MC's liquid mode (`tech_jinlong_1_filling_mode_1`), and
 * Planter's liquid mode (`tech_jinlong_1_planter_mode_1`). Other
 * facilities have no gated modes — their entire recipe set flows through
 * the facility-unlock tech.
 */
function buildGatedModesByFacility(
  rawNodes: RawNode[],
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const node of rawNodes) {
    if (node.action.actionType !== 3005) continue;
    const modeName = paramString(node.action.parameters[0]);
    const facilityId = paramString(node.action.parameters[1]);
    if (!modeName || !facilityId) continue;
    if (!KNOWN_FACILITY_IDS.has(facilityId)) continue;
    let bucket = out.get(facilityId);
    if (!bucket) {
      bucket = new Set();
      out.set(facilityId, bucket);
    }
    bucket.add(modeName);
  }
  return out;
}

/**
 * Build a `facilityId → Set<recipeId>` map of recipes gated by a
 * **separate recipe-specific tech** (upstream `actionType: 501` whose
 * parameter is a known recipe id, NOT an `item_bp_*` blueprint).
 *
 * Used by `resolveRecipeIds` to exclude these recipes from the broader
 * facility-unlock tech's recipe list — they're attached only to the
 * specific tech that gates them, matching in-game semantics.
 *
 * Today this covers `xiranite_oven_xiranite_enr_powder_1`, gated by
 * the hybrid `tech_jinlong_3_xiranite_enr_formula` (recipe unlock +
 * cap raise). Without this filter, the recipe would appear under both
 * the facility-unlock tech (`tech_jinlong_1_xiranite_oven_1`) and its
 * own gating tech.
 *
 * `recipeFacilityById` is the inverse of `recipesByFacilityMode`,
 * built once at the caller to avoid quadratic lookup here.
 */
function buildGatedRecipesByFacility(
  rawNodes: RawNode[],
  knownRecipes: Set<string>,
  recipeFacilityById: Map<string, string>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const node of rawNodes) {
    if (node.action.actionType !== 501) continue;
    const param = paramString(node.action.parameters[0]);
    if (!param || !knownRecipes.has(param)) continue;
    const facilityId = recipeFacilityById.get(param);
    if (!facilityId) continue;
    if (!KNOWN_FACILITY_IDS.has(facilityId)) continue;
    let bucket = out.get(facilityId);
    if (!bucket) {
      bucket = new Set();
      out.set(facilityId, bucket);
    }
    bucket.add(param);
  }
  return out;
}

function applyLeanFilter(
  allNodes: RawNode[],
  unlocksByTech: Map<string, string[]>,
  hybridCapRaises: Map<
    string,
    { action: ResolvedAction; nameOverride: LocHandle }
  >,
  recipesByFacilityMode: Map<string, Map<string, string[]>>,
  gatedModesByFacility: Map<string, Set<string>>,
  gatedRecipesByFacility: Map<string, Set<string>>,
  knownRecipes: Set<string>,
): { kept: ExtractedNode[]; allRawMap: Map<string, RawNode> } {
  const allRawMap = new Map<string, RawNode>(
    allNodes.map((n) => [n.techId, n]),
  );

  // Compute resolved actions per node. Hybrid cap-raises override the
  // standard resolver's result entirely.
  const kept = new Map<string, RawNode>();
  const resolvedActions = new Map<string, ResolvedAction[]>();
  const nameOverrides = new Map<string, LocHandle>();
  for (const node of allNodes) {
    const hybrid = hybridCapRaises.get(node.techId);
    if (hybrid) {
      kept.set(node.techId, node);
      resolvedActions.set(node.techId, [hybrid.action]);
      nameOverrides.set(node.techId, hybrid.nameOverride);
      continue;
    }
    const resolved = resolveActions(node.techId, node.action, unlocksByTech);
    if (resolved.length === 0) continue;
    kept.set(node.techId, node);
    resolvedActions.set(node.techId, resolved);
  }

  const rebuiltPre = rebuildPreNodes(kept, allRawMap);

  const out: ExtractedNode[] = [];
  for (const node of kept.values()) {
    const resolved = resolvedActions.get(node.techId);
    if (!resolved || resolved.length === 0) continue; // defensive

    const displayName = nameOverrides.get(node.techId) ?? node.name;

    if (resolved.length === 1) {
      const action = resolved[0];
      const recipeIds = resolveRecipeIds(
        action,
        [],
        node.action,
        recipesByFacilityMode,
        gatedModesByFacility,
        gatedRecipesByFacility,
        knownRecipes,
      );
      out.push({
        techId: node.techId,
        groupId: node.groupId,
        layerId: node.layer,
        preNodes: rebuiltPre.get(node.techId) ?? [],
        alreadyUnlocked: node.alreadyUnlock,
        action,
        recipeIds,
        name: displayName,
        desc: node.desc,
      });
    } else {
      // Multi-facility unlock — see prior comment.
      const sortedFacilities = resolved
        .filter((r) => r.kind === "unlock")
        .map((r) => r.facilityId)
        .sort();
      const primary = sortedFacilities[0];
      const additionalFacilities = sortedFacilities.slice(1);
      const action: ResolvedAction = { kind: "unlock", facilityId: primary };
      const recipeIds = resolveRecipeIds(
        action,
        additionalFacilities,
        node.action,
        recipesByFacilityMode,
        gatedModesByFacility,
        gatedRecipesByFacility,
        knownRecipes,
      );
      out.push({
        techId: node.techId,
        groupId: node.groupId,
        layerId: node.layer,
        preNodes: rebuiltPre.get(node.techId) ?? [],
        alreadyUnlocked: node.alreadyUnlock,
        action,
        additionalFacilities,
        recipeIds,
        name: displayName,
        desc: node.desc,
      });
    }
  }
  return { kept: out, allRawMap };
}

// ── Emission ───────────────────────────────────────────────────────────────

function emitDataFile(
  groups: RawGroup[],
  layers: RawLayer[],
  nodes: ExtractedNode[],
  baseCaps: RawFacilityBaseCap[],
  domains: FactoryDomain[],
): string {
  const header = `// AUTO-GENERATED — do not hand-edit. Run \`pnpm run extract:aic\` to regenerate.
//
// Derived from the upstream game-data dump. Localized strings live in
// \`public/locales/{lang}/aic.json\` and \`public/locales/{lang}/domain.json\`.

import type {
  AicGroup,
  AicLayer,
  AicNode,
  AicTechId,
  AicLayerId,
  FacilityBaseCap,
} from "@/types/aic";
import { AicGroupId } from "@/types/aic";
import type { Domain } from "@/types/domain";
import type { RecipeId } from "@/types/constants";
import { DomainId, FacilityId } from "@/types/constants";

`;

  // groups
  const groupsBlock =
    `export const aicGroups: readonly AicGroup[] = [\n` +
    groups
      .map((g) => {
        const idExpr =
          g.groupId === "tech_group_tundra"
            ? "AicGroupId.BASIC"
            : "AicGroupId.WULING";
        return `  { id: ${idExpr}, domainId: DomainId.${idToEnumKey(g.domainId)} },`;
      })
      .join("\n") +
    `\n];\n\n`;

  // layers
  const layersBlock =
    `export const aicLayers: readonly AicLayer[] = [\n` +
    layers
      .map((l) => {
        const groupExpr =
          l.groupId === "tech_group_tundra"
            ? "AicGroupId.BASIC"
            : "AicGroupId.WULING";
        return `  { id: ${JSON.stringify(l.layerId)} as AicLayerId, groupId: ${groupExpr}, order: ${l.order} },`;
      })
      .join("\n") +
    `\n];\n\n`;

  // nodes — emitted with action discriminant inline
  const nodeLines = nodes.map((n) => {
    const groupExpr =
      n.groupId === "tech_group_tundra"
        ? "AicGroupId.BASIC"
        : "AicGroupId.WULING";
    const preNodesExpr =
      n.preNodes.length === 0
        ? "[]"
        : `[${n.preNodes.map((p) => `${JSON.stringify(p)} as AicTechId`).join(", ")}]`;

    let actionExpr: string;
    if (n.action.kind === "unlock") {
      actionExpr = `{ kind: "unlock", facilityId: ${JSON.stringify(n.action.facilityId)} as FacilityId }`;
    } else if (n.action.kind === "modeUnlock") {
      actionExpr = `{ kind: "modeUnlock", facilityId: ${JSON.stringify(n.action.facilityId)} as FacilityId, modeName: ${JSON.stringify(n.action.modeName)} }`;
    } else {
      actionExpr = `{ kind: "capRaise", facilityId: ${JSON.stringify(n.action.facilityId)} as FacilityId, domainId: DomainId.${idToEnumKey(n.action.domainId)}, delta: ${n.action.delta} }`;
    }

    const additionalExpr =
      !n.additionalFacilities || n.additionalFacilities.length === 0
        ? "[]"
        : `[${n.additionalFacilities.map((f) => `${JSON.stringify(f)} as FacilityId`).join(", ")}]`;

    return `  {
    id: ${JSON.stringify(n.techId)} as AicTechId,
    groupId: ${groupExpr},
    layerId: ${JSON.stringify(n.layerId)} as AicLayerId,
    preNodes: ${preNodesExpr},
    alreadyUnlocked: ${n.alreadyUnlocked},
    action: ${actionExpr},
    additionalFacilities: ${additionalExpr},
  },`;
  });
  const nodesBlock =
    `export const aicNodes: readonly AicNode[] = [\n` +
    nodeLines.join("\n") +
    `\n];\n\n`;

  // base caps
  const baseCapsBlock =
    `export const facilityBaseCaps: readonly FacilityBaseCap[] = [\n` +
    baseCaps
      .map(
        (c) =>
          `  { facilityId: ${JSON.stringify(c.facilityId)} as FacilityId, domainId: DomainId.${idToEnumKey(c.domainId)}, base: ${c.base} },`,
      )
      .join("\n") +
    `\n];\n\n`;

  // domains — first-class registry. `isPinned` derived: starting domain
  // (sortId === 1) is always-active in the UI; others get an activation
  // toggle. Sorted by sortId for stable, ordered output.
  const sortedDomains = [...domains].sort((a, b) => a.sortId - b.sortId);
  const domainsBlock =
    `/**\n * First-class domain registry. Used by \`useDomainSettings\` and the\n * settings sheet's \`DomainSection\` wrapper. The AIC Plan is one of N\n * potential per-domain setting categories that compose against this.\n */\nexport const domains: readonly Domain[] = [\n` +
    sortedDomains
      .map(
        (d) =>
          `  { id: DomainId.${idToEnumKey(d.id)}, isPinned: ${d.sortId === 1}, sortId: ${d.sortId}, color: ${JSON.stringify(d.color)} },`,
      )
      .join("\n") +
    `\n];\n\n`;

  // recipes by tech — emitted as a Map literal so the runtime gets O(1) lookup
  const recipeEntries = nodes
    .filter((n) => n.recipeIds.length > 0)
    .map((n) => {
      const recipeList = n.recipeIds
        .map((r) => `${JSON.stringify(r)} as RecipeId`)
        .join(", ");
      return `  [${JSON.stringify(n.techId)} as AicTechId, [${recipeList}]],`;
    });
  const recipesBlock =
    `/**\n * Recipes each tech unlocks (or makes accessible via the facility/mode it opens).\n * Used by the info-tooltip in \`AicNodeRow\`.\n */\nexport const recipesByTech: ReadonlyMap<AicTechId, readonly RecipeId[]> = new Map([\n` +
    recipeEntries.join("\n") +
    `\n]);\n`;

  return header + groupsBlock + layersBlock + nodesBlock + baseCapsBlock + domainsBlock + recipesBlock;
}

interface LocalizedBundle {
  groups: Record<string, { name: string }>;
  layers: Record<string, { name: string }>;
  nodes: Record<string, { name: string }>;
}

/**
 * Separate locale bundle for the `domain` namespace. Domain names are
 * generic (not AIC-specific) and may be reused by future per-domain
 * settings categories, so they live in their own namespace file.
 */
interface DomainLocalizedBundle {
  domains: Record<string, { name: string }>;
}

function buildDomainLocaleBundle(
  i18nTable: Record<string, string>,
  domains: FactoryDomain[],
): DomainLocalizedBundle {
  const out: DomainLocalizedBundle = { domains: {} };
  const sorted = [...domains].sort((a, b) => a.sortId - b.sortId);
  for (const d of sorted) {
    const name = d.nameHashId ? (i18nTable[d.nameHashId] ?? "") : "";
    out.domains[d.id] = { name };
  }
  return out;
}

function buildLocaleBundle(
  i18nTable: Record<string, string>,
  itemNameHashById: Map<string, string>,
  groups: RawGroup[],
  layers: RawLayer[],
  nodes: ExtractedNode[],
): LocalizedBundle {
  function lookup(handle: LocHandle | undefined): string {
    if (!handle || typeof handle.id !== "string") return "";
    return i18nTable[handle.id] ?? "";
  }

  /**
   * Resolve a node's display name. For hybrid cap-raise techs, the
   * `name.id` field is an item id (from `MILESTONE_ITEM_PATTERNS`) — look
   * up the item's name hash via `itemNameHashById`, then resolve via the
   * locale's i18n table.
   */
  function resolveNodeName(handle: LocHandle): string {
    if (!handle || typeof handle.id !== "string") return "";
    // Heuristic: if the handle id looks like an item id (starts with `item_`),
    // resolve via the item-name hash map; otherwise it's a direct i18n hash.
    if (handle.id.startsWith("item_")) {
      const hash = itemNameHashById.get(handle.id);
      if (!hash) return handle.id;
      return i18nTable[hash] ?? handle.id;
    }
    return i18nTable[handle.id] ?? "";
  }

  const out: LocalizedBundle = { groups: {}, layers: {}, nodes: {} };

  for (const g of groups) {
    out.groups[g.groupId] = {
      name: lookup(g.groupName),
    };
  }

  // Layers — sort by group then order for stable output.
  // Apply Title Case normalisation to handle upstream all-caps quirks
  // ("WULING AIC I" → "Wuling AIC I"). Groups left untouched per design.
  const sortedLayers = [...layers].sort((a, b) => {
    if (a.groupId !== b.groupId) return a.groupId.localeCompare(b.groupId);
    return a.order - b.order;
  });
  for (const l of sortedLayers) {
    out.layers[l.layerId] = { name: titleCaseIfAllCaps(lookup(l.name)) };
  }

  // Nodes — sort by id for stable output.
  const sortedNodes = [...nodes].sort((a, b) => a.techId.localeCompare(b.techId));
  for (const n of sortedNodes) {
    out.nodes[n.techId] = {
      name: resolveNodeName(n.name),
    };
  }

  return out;
}

/**
 * Build an i18n-friendly map of `itemId → hash` for milestone-item names.
 * Reads ItemTable.json once; the resulting map is consulted per-locale to
 * resolve hybrid cap-raise nodes whose `name.id` is an itemId override.
 */
function loadItemNameHashes(tableCfg: string): Map<string, string> {
  const file = readJsonWithHashIdsAsStrings(
    path.join(tableCfg, "ItemTable.json"),
  );
  const out = new Map<string, string>();
  for (const [itemId, entry] of Object.entries(file)) {
    const e = entry as Record<string, unknown>;
    const nameField = e.name as LocHandle | undefined;
    if (!nameField || typeof nameField.id !== "string") continue;
    out.set(itemId, nameField.id);
  }
  return out;
}

// ── Main ───────────────────────────────────────────────────────────────────

export function run(): void {
  if (!fs.existsSync(DATA_DIR)) {
    console.error(
      `[${SCRIPT_TAG}] ENDFIELD_DATA_DIR not found: ${DATA_DIR}`,
    );
    console.error(
      `[${SCRIPT_TAG}] Set ENDFIELD_DATA_DIR env var or place game data at ${DEFAULT_DATA_DIR}`,
    );
    process.exit(1);
  }

  const tableCfg = path.join(DATA_DIR, "TableCfg");
  console.log(`[${SCRIPT_TAG}] Reading from: ${tableCfg}`);

  const rawGroups = loadGroups(tableCfg);
  const rawLayers = loadLayers(tableCfg);
  const rawNodes = loadNodes(tableCfg);
  const baseCaps = loadFacilityBaseCaps(tableCfg);
  const unlocksByTech = loadFacilityUnlocksByTech(tableCfg);
  const recipesByFacilityMode = loadRecipesByFacilityMode(tableCfg);
  const gatedModesByFacility = buildGatedModesByFacility(rawNodes);
  const itemNameHashById = loadItemNameHashes(tableCfg);
  const rawDomains = computeFactoryDomains();

  // Build the set of known recipe ids (any recipe in FactoryMachineCraftTable
  // we can reference from a recipeUnlock-style action). Used by `resolveRecipeIds`.
  const knownRecipes = new Set<string>();
  // Inverse index: recipe id → facility id. Used by
  // `buildGatedRecipesByFacility` to look up which facility a
  // recipe-specific 501 tech's parameter belongs to.
  const recipeFacilityById = new Map<string, string>();
  for (const [facilityId, byMode] of recipesByFacilityMode) {
    for (const recipes of byMode.values()) {
      for (const r of recipes) {
        knownRecipes.add(r);
        recipeFacilityById.set(r, facilityId);
      }
    }
  }

  const gatedRecipesByFacility = buildGatedRecipesByFacility(
    rawNodes,
    knownRecipes,
    recipeFacilityById,
  );

  // English i18n table — canonical source for `+N` digit parsing.
  // (Numbers are language-invariant; we don't need to re-parse per locale.)
  const enI18nPath = path.join(tableCfg, "I18nTextTable_EN.json");
  if (!fs.existsSync(enI18nPath)) {
    console.error(
      `[extract-aic] Required I18nTextTable_EN.json not found: ${enI18nPath}`,
    );
    process.exit(1);
  }
  const enI18n = readJson(enI18nPath) as Record<string, string>;

  // Self-consistency check on explicit cap-raises before we synthesize any.
  selfCheckExplicitCapRaises(rawNodes, enI18n);

  // Hybrid cap-raise detection (e.g. Forge Expansion III, where the +N
  // delta lives in the desc text rather than action.parameters).
  const hybridCapRaises = findHybridCapRaises(rawNodes, enI18n);
  if (hybridCapRaises.size > 0) {
    console.log(
      `[extract-aic] Detected ${hybridCapRaises.size} hybrid cap-raise tech(s):`,
    );
    for (const [techId, info] of hybridCapRaises) {
      if (info.action.kind === "capRaise") {
        console.log(
          `  ${techId} → +${info.action.delta} on ${info.action.facilityId} in ${info.action.domainId}`,
        );
      }
    }
  }

  console.log(
    `[extract-aic] Groups: ${rawGroups.length}, Layers: ${rawLayers.length}, Raw nodes: ${rawNodes.length}, Base caps: ${baseCaps.length}, Domains: ${rawDomains.length}, Tech→Facility entries: ${unlocksByTech.size}, Recipes: ${knownRecipes.size}`,
  );

  const { kept } = applyLeanFilter(
    rawNodes,
    unlocksByTech,
    hybridCapRaises,
    recipesByFacilityMode,
    gatedModesByFacility,
    gatedRecipesByFacility,
    knownRecipes,
  );
  console.log(
    `[extract-aic] Kept ${kept.length} nodes after lean filter (dropped ${rawNodes.length - kept.length}).`,
  );

  // Sort layers ascending by (group, order). Groups in stable order.
  const sortedGroups = [...rawGroups].sort((a, b) =>
    a.groupId.localeCompare(b.groupId),
  );
  const sortedLayers = [...rawLayers].sort((a, b) => {
    if (a.groupId !== b.groupId) return a.groupId.localeCompare(b.groupId);
    return a.order - b.order;
  });
  // Nodes: sort by (groupId, layerId, techId) for stable, layered output.
  const sortedNodes = [...kept].sort((a, b) => {
    if (a.groupId !== b.groupId) return a.groupId.localeCompare(b.groupId);
    if (a.layerId !== b.layerId) return a.layerId.localeCompare(b.layerId);
    return a.techId.localeCompare(b.techId);
  });
  const sortedBaseCaps = [...baseCaps].sort((a, b) => {
    if (a.facilityId !== b.facilityId)
      return a.facilityId.localeCompare(b.facilityId);
    return a.domainId.localeCompare(b.domainId);
  });

  // Emit src/data/aic-plans.ts
  const dataFile = emitDataFile(
    sortedGroups,
    sortedLayers,
    sortedNodes,
    sortedBaseCaps,
    rawDomains,
  );
  const dataOutPath = path.join(REPO_ROOT, "src", "data", "aic-plans.ts");
  fs.writeFileSync(dataOutPath, toLF(dataFile), "utf-8");
  console.log(
    `[extract-aic] Wrote ${path.relative(REPO_ROOT, dataOutPath)}`,
  );

  // Emit one locale file per supported language.
  for (const [appLang, gameLang] of Object.entries(LANG_MAP)) {
    const i18nPath = path.join(tableCfg, `I18nTextTable_${gameLang}.json`);
    if (!fs.existsSync(i18nPath)) {
      console.warn(
        `[extract-aic] Missing I18n file for ${appLang} (${gameLang}): ${i18nPath} — skipping`,
      );
      continue;
    }
    const i18nTable = readJson(i18nPath) as Record<string, string>;
    const bundle = buildLocaleBundle(
      i18nTable,
      itemNameHashById,
      sortedGroups,
      sortedLayers,
      sortedNodes,
    );
    const outDir = path.join(REPO_ROOT, "public", "locales", appLang);
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, "aic.json");
    fs.writeFileSync(
      outPath,
      toLF(JSON.stringify(bundle, null, 2) + "\n"),
      "utf-8",
    );

    // Separate domain.json — generic namespace, may be reused by future
    // per-domain setting categories.
    const domainBundle = buildDomainLocaleBundle(i18nTable, rawDomains);
    const domainOutPath = path.join(outDir, "domain.json");
    fs.writeFileSync(
      domainOutPath,
      toLF(JSON.stringify(domainBundle, null, 2) + "\n"),
      "utf-8",
    );

    const resolved =
      Object.values(bundle.groups).filter((v) => v.name.length > 0).length +
      Object.values(bundle.layers).filter((v) => v.name.length > 0).length +
      Object.values(bundle.nodes).filter((v) => v.name.length > 0).length +
      Object.values(domainBundle.domains).filter((v) => v.name.length > 0).length;
    console.log(
      `[extract-aic] ${appLang.padEnd(8)} -> ${path.relative(REPO_ROOT, outPath)} + domain.json (resolved entries: ${resolved})`,
    );
  }

  console.log("[extract-aic] Done.");
}
