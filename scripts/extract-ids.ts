/**
 * Generate `src/types/constants.ts` from upstream game data + manual seeds.
 *
 * Three enums are fully regenerated each run:
 *   - `ItemId`     — union of auto-derived recipe I/O ids + sentinels + manual refs
 *   - `RecipeId`   — union of auto-derived recipes (machine-craft + fluid-consume) + manual
 *   - `FacilityId` — union of buildings-with-recipes + Group-A allowlist + manual
 *
 * Two blocks are **preserved verbatim** from the current file:
 *   - `RegionStructureId` — region-exclusive structure ids whose source
 *     of truth lives in `src/data/region-structures.ts`; upstream tables
 *     scatter these ids across nested `actionParams` strings with name
 *     mismatches, so manual ownership is the lower-risk path.
 *   - `BinId`             — runtime brand for dynamically-built bin ids,
 *     not part of the closed-set enum machinery.
 *
 * Type aliases (`type X = ...`) and the `export { ... }` / `export type
 * { ... }` blocks below the enums are also preserved as-is.
 *
 * Per-key inline comments inside enums (e.g. the `TOOLS_ASSEBLING_MC_1`
 * typo note, the `LIQUID_CLEAN_GATE_1` synthetic-facility explanation)
 * travel with their key across regenerations — extracted by
 * `enum-parse.parseEnumBlock` and re-emitted in `emitEnumBody`.
 *
 * Safety guards:
 *   1. **Orphan guard** — scans `src/**` (excluding generated files +
 *      constants.ts itself) for `<Enum>.<KEY>` refs; fails hard listing
 *      any key absent from the freshly-emitted enum. Catches the case
 *      where an upstream-removed id is still referenced in hand-written
 *      code (tests, components, hooks, lib).
 *   2. **Churn report** — non-blocking summary of added/removed ids per
 *      enum, surfaced so unexpected deltas in a regen are visible.
 *
 * Run: `pnpm run extract:ids`
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { emitEnumBody, idToEnumKey } from "./lib/codegen";
import { parseEnumBlock, type EnumEntry } from "./lib/enum-parse";
import { computeGasSustain } from "./lib/gas-sustain";
import { computeManualSeed } from "./lib/manual";
import { computeAutoModeled } from "./lib/modeled-sets";
import { computePowerStation } from "./lib/power-station";
import { computeRegionSubsystems } from "./lib/region-subsystems";
import { computeFactoryDomains } from "./lib/domains";
import { ensureDataDir, REPO_ROOT } from "./lib/paths";
import { toLF, writeStable } from "./lib/io";

const SCRIPT_TAG = "extract-ids";
const CONSTANTS_PATH = path.join(REPO_ROOT, "src", "types", "constants.ts");

/**
 * Files excluded from the orphan-guard scan. These are auto-generated
 * (regenerated downstream in the master pipeline, so their refs always
 * self-correct) or are the generation target itself.
 */
const GUARD_EXCLUDED_FILES: ReadonlySet<string> = new Set([
  path.join("src", "types", "constants.ts"),
  path.join("src", "data", "facilities.ts"),
  path.join("src", "data", "recipes.ts"),
  path.join("src", "data", "items.ts"),
  path.join("src", "data", "aic-plans.ts"),
  path.join("src", "data", "region-subsystems.ts"),
  path.join("src", "data", "power.ts"),
  path.join("src", "data", "gas-sustain.ts"),
]);

/**
 * Build emission entries by joining `desiredValues` against the existing
 * enum (parsed from the on-disk constants.ts) so per-key leading comments
 * are preserved across regenerations.
 */
function buildEntries(
  desiredValues: Iterable<string>,
  oldEntries: EnumEntry[],
): { key: string; value: string; leadingComment: string }[] {
  const oldByKey = new Map(oldEntries.map((e) => [e.key, e]));
  const out: { key: string; value: string; leadingComment: string }[] = [];
  const seenKeys = new Set<string>();
  for (const value of desiredValues) {
    const key = idToEnumKey(value);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({
      key,
      value,
      leadingComment: oldByKey.get(key)?.leadingComment ?? "",
    });
  }
  return out;
}

interface ChurnSummary {
  added: string[];
  removed: string[];
}

function churnSummary(
  newKeys: ReadonlySet<string>,
  oldKeys: ReadonlySet<string>,
): ChurnSummary {
  const added: string[] = [];
  const removed: string[] = [];
  for (const k of newKeys) if (!oldKeys.has(k)) added.push(k);
  for (const k of oldKeys) if (!newKeys.has(k)) removed.push(k);
  added.sort();
  removed.sort();
  return { added, removed };
}

function logChurn(name: string, churn: ChurnSummary): void {
  if (churn.added.length === 0 && churn.removed.length === 0) {
    console.log(`  ${name.padEnd(20)} unchanged`);
    return;
  }
  console.log(
    `  ${name.padEnd(20)} +${churn.added.length} / -${churn.removed.length}`,
  );
  for (const k of churn.added) console.log(`    + ${k}`);
  for (const k of churn.removed) console.log(`    - ${k}`);
}

/** Walk `dir` recursively, yielding `.ts`/`.tsx` file paths (relative to REPO_ROOT). */
function* walkTsFiles(dir: string): Generator<string> {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkTsFiles(full);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
    ) {
      yield full;
    }
  }
}

/**
 * Orphan-guard: scan all `.ts`/`.tsx` under `src/` (minus excluded files)
 * for `<Enum>.<KEY>` references; collect any whose key is absent from
 * the corresponding freshly-emitted set. Returns the union of orphans
 * (sorted, deduped) per enum.
 */
function findOrphanRefs(emitted: {
  ItemId: ReadonlySet<string>;
  RecipeId: ReadonlySet<string>;
  FacilityId: ReadonlySet<string>;
  RegionStructureId: ReadonlySet<string>;
  DomainId: ReadonlySet<string>;
}): Record<string, Array<{ key: string; file: string }>> {
  const orphans: Record<string, Array<{ key: string; file: string }>> = {
    ItemId: [],
    RecipeId: [],
    FacilityId: [],
    RegionStructureId: [],
    DomainId: [],
  };
  const enumNames = [
    "ItemId",
    "RecipeId",
    "FacilityId",
    "RegionStructureId",
    "DomainId",
  ] as const;
  const srcDir = path.join(REPO_ROOT, "src");
  for (const file of walkTsFiles(srcDir)) {
    const rel = path.relative(REPO_ROOT, file);
    if (GUARD_EXCLUDED_FILES.has(rel)) continue;
    const text = fs.readFileSync(file, "utf-8");
    for (const enumName of enumNames) {
      const re = new RegExp(`\\b${enumName}\\.([A-Z_][A-Z0-9_]*)\\b`, "g");
      for (const m of text.matchAll(re)) {
        const key = m[1];
        if (!emitted[enumName].has(key)) {
          orphans[enumName].push({ key, file: rel });
        }
      }
    }
  }
  return orphans;
}

function emitEnum(
  values: Iterable<string>,
  oldEntries: EnumEntry[],
): { body: string; keys: Set<string>; churn: ChurnSummary } {
  const entries = buildEntries(values, oldEntries);
  const body = emitEnumBody(entries);
  const keys = new Set(entries.map((e) => e.key));
  const oldKeys = new Set(oldEntries.map((e) => e.key));
  return { body, keys, churn: churnSummary(keys, oldKeys) };
}

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  console.log(`[${SCRIPT_TAG}] Reading current ${path.relative(REPO_ROOT, CONSTANTS_PATH)}`);

  const text = fs.readFileSync(CONSTANTS_PATH, "utf-8");

  // Parse the four regenerable enums (entry text + comments + block bounds).
  const itemParsed = parseEnumBlock(CONSTANTS_PATH, "ItemId");
  const recipeParsed = parseEnumBlock(CONSTANTS_PATH, "RecipeId");
  const facilityParsed = parseEnumBlock(CONSTANTS_PATH, "FacilityId");
  const regionParsed = parseEnumBlock(CONSTANTS_PATH, "RegionStructureId");
  const domainParsed = parseEnumBlock(CONSTANTS_PATH, "DomainId");

  // Auto-derive from upstream.
  console.log(`[${SCRIPT_TAG}] Computing auto-modeled sets…`);
  const auto = computeAutoModeled();
  const manualSeed = computeManualSeed();
  // Region subsystems (map-placed structures + their collapsed facility +
  // recipe variants — today the Wuling sewage node). Generated into
  // `src/data/region-subsystems.ts`; their ids must be in the enums and
  // `RegionStructureId` is generated from the structure set.
  const region = computeRegionSubsystems();
  // Thermal Bank power generation (the `power_station_1` facility + its
  // synthetic battery-burn recipes). Generated into `src/data/power.ts`;
  // its facility/recipe ids must be in the enums (fuel item ids are
  // unioned too as a safety net — today all batteries are recipe I/O).
  const power = computePowerStation();
  // 1.4 gas-sustain model (transmuter catalysts + vaporizer envs).
  // Generated into `src/data/gas-sustain.ts`; the synthetic
  // `vaporize_*` recipe ids + the vaporizer facility must be in the
  // enums (drain/env gas item ids unioned too as a safety net — today
  // all of them are recipe I/O already).
  const gasSustain = computeGasSustain();
  // Factory domains (regions) — DomainId is generated from these.
  const factoryDomains = computeFactoryDomains();

  // Union sets.
  const itemValues = new Set<string>([
    ...auto.autoItemIds,
    ...manualSeed.itemIds,
    ...region.ids.itemIds,
    ...power.ids.itemIds,
    ...gasSustain.ids.itemIds,
  ]);
  const recipeValues = new Set<string>([
    ...auto.autoRecipes.map((r) => r.id),
    ...manualSeed.recipeIds,
    ...region.ids.recipeIds,
    ...power.ids.recipeIds,
    ...gasSustain.ids.recipeIds,
  ]);
  const facilityValues = new Set<string>([
    ...auto.autoFacilityIds,
    ...manualSeed.facilityIds,
    ...region.ids.facilityIds,
    ...power.ids.facilityIds,
    ...gasSustain.ids.facilityIds,
  ]);
  const regionStructureValues = new Set<string>(region.ids.structureIds);
  const domainValues = new Set<string>(factoryDomains.map((d) => d.id));

  const itemEmit = emitEnum(itemValues, itemParsed.entries);
  const recipeEmit = emitEnum(recipeValues, recipeParsed.entries);
  const facilityEmit = emitEnum(facilityValues, facilityParsed.entries);
  const regionEmit = emitEnum(
    regionStructureValues,
    regionParsed.entries,
  );
  const domainEmit = emitEnum(domainValues, domainParsed.entries);
  const regionKeys = regionEmit.keys;

  // Orphan-guard pass.
  console.log(`[${SCRIPT_TAG}] Running orphan-guard…`);
  const orphans = findOrphanRefs({
    ItemId: itemEmit.keys,
    RecipeId: recipeEmit.keys,
    FacilityId: facilityEmit.keys,
    RegionStructureId: regionKeys,
    DomainId: domainEmit.keys,
  });
  const orphanCount = Object.values(orphans).reduce(
    (s, arr) => s + arr.length,
    0,
  );
  if (orphanCount > 0) {
    console.error(
      `[${SCRIPT_TAG}] FATAL: ${orphanCount} orphan reference(s) found. ` +
        `The generated enum(s) would drop these keys but src/ still references them:`,
    );
    for (const enumName of Object.keys(orphans)) {
      const list = orphans[enumName];
      if (list.length === 0) continue;
      console.error(`  ${enumName}:`);
      // Dedup by (key, file) for cleaner output.
      const seen = new Set<string>();
      for (const { key, file } of list) {
        const sig = `${key}|${file}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        console.error(`    ${enumName}.${key}  in  ${file}`);
      }
    }
    console.error(
      `[${SCRIPT_TAG}] Re-run the relevant extractor (or add the id to the ` +
        `upstream dump / a region subsystem) before regenerating, or remove ` +
        `the orphan refs.`,
    );
    process.exit(1);
  }

  // Splice new enum bodies into the file (preserve everything else).
  // Normalize the source to LF up front — `parseEnumBlock` offsets in
  // `itemParsed`/etc. were computed against the original CRLF-mixed
  // text, so we re-locate the block headers fresh in `out`. Process
  // bottom-up (highest start offset first) so earlier offsets stay
  // valid as later splices reshape the tail. Final write re-CRLFs to
  // match `.gitattributes` (`* text=auto eol=crlf`).
  let out = text.replace(/\r\n/g, "\n");
  const enumPlan: Array<{ name: string; body: string }> = [
    { name: "ItemId", body: itemEmit.body },
    { name: "RecipeId", body: recipeEmit.body },
    { name: "FacilityId", body: facilityEmit.body },
    { name: "RegionStructureId", body: regionEmit.body },
    { name: "DomainId", body: domainEmit.body },
  ];
  const ordered = enumPlan
    .map((p) => ({ ...p, start: out.indexOf(`const ${p.name} = {`) }))
    .sort((a, b) => b.start - a.start);
  for (const plan of ordered) {
    if (plan.start < 0) {
      throw new Error(`extract-ids: block 'const ${plan.name} = {' missing`);
    }
    const headerEnd = out.indexOf("{", plan.start) + 1;
    const closeIdx = out.indexOf("} as const;", headerEnd);
    if (closeIdx < 0) {
      throw new Error(
        `extract-ids: '} as const;' missing for ${plan.name}`,
      );
    }
    out =
      out.slice(0, headerEnd) +
      plan.body +
      "} as const;" +
      out.slice(closeIdx + "} as const;".length);
  }

  writeStable(CONSTANTS_PATH, toLF(out));

  // Summary
  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, CONSTANTS_PATH)}`);
  console.log(`  ItemId        emitted: ${itemEmit.keys.size}`);
  console.log(`  RecipeId      emitted: ${recipeEmit.keys.size}`);
  console.log(`  FacilityId    emitted: ${facilityEmit.keys.size}`);
  console.log(`  RegionStructureId emitted: ${regionEmit.keys.size}`);
  console.log(`  DomainId      emitted: ${domainEmit.keys.size}`);
  console.log("");
  console.log(`[${SCRIPT_TAG}] Churn vs previous file:`);
  logChurn("ItemId", itemEmit.churn);
  logChurn("RecipeId", recipeEmit.churn);
  logChurn("FacilityId", facilityEmit.churn);
  logChurn("RegionStructureId", regionEmit.churn);
  logChurn("DomainId", domainEmit.churn);
}
