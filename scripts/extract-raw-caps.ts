/**
 * Generate the per-region default raw-material caps (items/min) — each
 * region's maximum mining output at max Regional Development Level —
 * entirely from the local game-data dump. No observed values, no network.
 *
 * Writes:
 *   - src/data/raw-caps.ts  (defaultRawCapsByDomain)
 *
 * Sources (all under ENDFIELD_DATA_DIR):
 *
 *   - `assets/beyond/dynamicassets/gamedata/levelgenforruntime/`
 *     `TotalFactoryRegions.json` — scene entity data: `regions[]` each
 *     carry a `sceneId` plus `mines[]` with an `itemId` and a
 *     `densityLevel` schedule of flat `(devLevel, outputPercent)` pairs,
 *     e.g. `[1,0, 1,0, 1,50, 7,100]` = locked → 50% ("low purity") at
 *     dev 1 → 100% ("high purity") at dev 7. Permanently-low spots gate
 *     the 100% stage behind dev level 999.
 *
 *     CAVEAT (1.4 investigation): the BELOW-max-dev semantics of these
 *     pairs are uncertain. `DomainDataTable`'s per-level
 *     `isMineOutputUp` events are likely the authoritative in-game
 *     trigger — the 1.0 ore schedules' stage levels coincide with their
 *     scene's event levels (absolute reading), but the 1.4 gas scene
 *     `map02_lv008` has a single event at dev 21 while its schedules'
 *     absolute stage levels top out at 10; observed in-game behavior
 *     (mixed High/Low purity at dev 20, upgrade announced for 21)
 *     matches a CUMULATIVE-delta reading there instead. AT MAX DEV —
 *     which is all this script emits — the readings agree for every
 *     current gas vent (all reach their final stage), and the absolute
 *     reading reproduces the panel-verified ore caps, so we keep the
 *     absolute decode. The "node not fully developed at max dev"
 *     warning below is the tripwire if future data makes the decodes
 *     diverge at max dev.
 *   - `TableCfg/DomainDataTable.json` — `levelGroup` (sceneId → domain)
 *     and each domain's max development level
 *     (= `domainDevelopmentLevel.length`).
 *   - `TableCfg/FactoryMinerTable.json` — base per-spot rate:
 *     `produceRate` per `msPerRound` round (20/min for every ore and
 *     rig tier; consistency-checked).
 *   - `TableCfg/FactoryGasMinerTable.json` — 1.4+ gas-vent rates
 *     (`gas_pump_1`, 20/min), merged into the same rate map. Mine items
 *     with no rate in either table (e.g. the 3 acid-gas vents no
 *     extractor supports yet) are skipped with a warning.
 *
 *     cap(domain, ore) = Σ mines: rate(ore) × densityAtMaxDev / 100
 *     cap(domain, gas) = Σ mines: rate(gas) × densityAtMaxDev / 50
 *
 * Gas density is HALF-SCALE: verified in-game (1.4), a "High Purity"
 * vent (density 50) yields the full 20/min and a "Low Purity" vent
 * (density 25) yields 10/min — so 50 is 100% output for gas, while ore
 * keeps the 100-scale (100 = high purity, 50 = low).
 *
 * Verified against the in-game region panel: Valley IV 560/1080/240,
 * Wuling 540/120/360 (incl. Wuling's 10 permanently-low originium
 * spots at 50% density). A patch that raises a domain's dev cap or adds
 * mineral beds only requires refreshed dump data — no script changes.
 *
 * NOTE: the public dump repos don't ship `DynamicAssets` — the
 * LevelGenForRuntime files must be extracted from the game client once
 * per patch (AnimeStudio CLI):
 *
 *   AnimeStudio.CLI.exe "<game>\Endfield_Data\StreamingAssets\VFS" out `
 *     --game ArknightsEndfield --types TextAsset `
 *     --containers "levelgenforruntime" --group_assets ByContainer
 *
 * then copy the exported `assets/` tree into ENDFIELD_DATA_DIR. The
 * script fails with these instructions when the file is missing.
 *
 * Run: `pnpm run extract:raw-caps`
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { computeFactoryDomains } from "./lib/domains";
import { readJson, toLF, writeStable } from "./lib/io";
import { ASSETS_DIR, DATA_DIR, ensureDataDir, REPO_ROOT, tablePath } from "./lib/paths";
import { getPhaseMap, PHASE_GAS } from "./lib/phase";

const SCRIPT_TAG = "extract-raw-caps";

/** Gas items use the half-scale density model (50 = full output). */
function isGasItem(itemId: string): boolean {
  return getPhaseMap().get(itemId) === PHASE_GAS;
}
const OUT_PATH = path.join(REPO_ROOT, "src", "data", "raw-caps.ts");

/**
 * Panel-verified caps the scene data CAN'T produce, keyed
 * `domainId → itemId → items/min`.
 *
 * The 1.4 "Homecoming" Wuling expansion added mineable gas vents across
 * the map (Wuling City / Marker Stone / Jingyu Valley) plus two new
 * regions (Yinglung Pass, North Wuling Exclusion Zone) with more gas +
 * copper. None of that is in the extractable data: `TotalFactoryRegions`
 * still carries only the pre-expansion Wuling layout (its lone gas scene
 * `map02_lv008` is a gas-environment cluster, not the mineable vents),
 * and no table stores regional caps directly (`DomainDataTable` only
 * flags `isMineOutputUp` as a boolean, with no amounts). So these three
 * are read straight off the in-game region panel at max dev.
 *
 * These OVERRIDE the scene-derived value. A divergence tripwire
 * (`applyManualOverrides`) warns while they disagree and tells you to
 * DELETE the entry once the refreshed data reproduces the same number —
 * so this map can never silently outlive the data gap it patches.
 */
const MANUAL_CAP_OVERRIDES: ReadonlyMap<
  string,
  ReadonlyMap<string, number>
> = new Map([
  [
    "domain_2",
    new Map<string, number>([
      ["item_copper_ore", 420], // 18×high (360) + new region: 1×high + 4×low
      ["item_gas_inert", 460], // 23 High-Purity vents at dev 24
      ["item_gas_xiranite", 100], // 5 High-Purity vents (North Wuling)
    ]),
  ],
]);

const SCENE_FILE = "TotalFactoryRegions.json";
const SCENE_FILE_CANDIDATES = [
  // AnimeStudio `--group_assets ByContainer` export layout (observed).
  "assets/beyond/dynamicassets/gamedata/levelgenforruntime",
  // Canonical asset-path casing (per ExtendData/Main/StringPathHash.json).
  "Assets/Beyond/DynamicAssets/GameData/LevelGenForRuntime",
  "DynamicAssets/GameData/LevelGenForRuntime",
];

// ── scene-file discovery ─────────────────────────────────────────────────────

/**
 * Locate `TotalFactoryRegions.json` under the data dir: known layouts
 * first, then a full recursive scan (case-insensitive, `.txt` variant
 * tolerated — AnimeStudio exports TextAssets as `.txt` when "restore
 * extension" is off).
 */
function findSceneFile(): string | null {
  for (const root of [ASSETS_DIR, DATA_DIR]) {
    if (!fs.existsSync(root)) continue;
    for (const dir of SCENE_FILE_CANDIDATES) {
      for (const name of [SCENE_FILE, SCENE_FILE.replace(".json", ".txt")]) {
        const p = path.join(root, dir, name);
        if (fs.existsSync(p)) return p;
      }
    }
    const wanted = SCENE_FILE.toLowerCase().replace(/\.json$/, "");
    const entries = fs.readdirSync(root, {
      recursive: true,
      withFileTypes: true,
    });
    for (const e of entries) {
      if (!e.isFile()) continue;
      const base = e.name.toLowerCase().replace(/\.(json|txt)$/, "");
      if (base === wanted) return path.join(e.parentPath, e.name);
    }
  }
  return null;
}

function sceneFileMissingError(): never {
  console.error(
    [
      `[${SCRIPT_TAG}] ${SCENE_FILE} not found under ${ASSETS_DIR} or ${DATA_DIR}`,
      `[${SCRIPT_TAG}] The public dump doesn't include DynamicAssets; extract it`,
      `[${SCRIPT_TAG}] from the game client with AnimeStudio CLI:`,
      `[${SCRIPT_TAG}]   AnimeStudio.CLI.exe "<game>\\Endfield_Data\\StreamingAssets\\VFS" <out>`,
      `[${SCRIPT_TAG}]     --game ArknightsEndfield --types TextAsset`,
      `[${SCRIPT_TAG}]     --containers "levelgenforruntime" --group_assets ByContainer`,
      `[${SCRIPT_TAG}] then copy the exported assets/ tree into the data dir.`,
    ].join("\n"),
  );
  process.exit(1);
}

// ── upstream tables ──────────────────────────────────────────────────────────

interface RawMiner {
  id: string;
  msPerRound: number;
  mineable?: Array<{ miningItemId?: string; produceRate?: number }>;
}

/**
 * Per-spot mining rate (items/min) for every minable item, from
 * `FactoryMinerTable.json` (ore rigs) merged with 1.4's
 * `FactoryGasMinerTable.json` (gas extractors — same shape). Throws if
 * two miner tiers disagree on an item's rate — the "one flat rate per
 * item" assumption underpins the density model (densities scale this
 * base rate).
 */
function computeMinerRates(): Map<string, number> {
  const miners: Record<string, RawMiner> = {
    ...readJson<Record<string, RawMiner>>(tablePath("FactoryMinerTable")),
    ...readJson<Record<string, RawMiner>>(tablePath("FactoryGasMinerTable")),
  };
  const rates = new Map<string, number>();
  for (const miner of Object.values(miners)) {
    if (!miner || typeof miner !== "object") continue;
    if (!Number.isFinite(miner.msPerRound) || miner.msPerRound <= 0) continue;
    for (const m of miner.mineable ?? []) {
      const itemId = m.miningItemId;
      const produceRate = m.produceRate;
      if (typeof itemId !== "string" || itemId.length === 0) continue;
      if (!Number.isFinite(produceRate) || (produceRate as number) <= 0) {
        continue;
      }
      const perMinute = ((produceRate as number) * 60_000) / miner.msPerRound;
      const prev = rates.get(itemId);
      if (prev !== undefined && Math.abs(prev - perMinute) > 1e-9) {
        throw new Error(
          `[${SCRIPT_TAG}] FactoryMinerTable rate mismatch for ${itemId}: ` +
            `${prev}/min vs ${perMinute}/min (miner ${miner.id})`,
        );
      }
      rates.set(itemId, perMinute);
    }
  }
  if (rates.size === 0) {
    throw new Error(`[${SCRIPT_TAG}] FactoryMinerTable yielded no miner rates`);
  }
  return rates;
}

interface RawDomainDevLevel {
  domainDevelopmentLevel?: number;
}
interface RawDomainData {
  domainId?: string;
  levelGroup?: string[];
  domainDevelopmentLevel?: RawDomainDevLevel[];
}

interface DomainInfo {
  domainId: string;
  sortId: number;
  maxDevLevel: number;
  levelGroup: ReadonlySet<string>;
}

/**
 * Factory domains (the ones in the generated `DomainId` enum) joined
 * with their `levelGroup` scene sets and max development level from
 * `DomainDataTable`.
 */
function computeDomainInfos(): DomainInfo[] {
  const table = readJson<Record<string, RawDomainData>>(
    tablePath("DomainDataTable"),
  );
  const out: DomainInfo[] = [];
  for (const d of computeFactoryDomains()) {
    const raw = table[d.id];
    const maxDevLevel = raw?.domainDevelopmentLevel?.length ?? 0;
    const levelGroup = new Set(raw?.levelGroup ?? []);
    if (maxDevLevel === 0 || levelGroup.size === 0) {
      throw new Error(
        `[${SCRIPT_TAG}] DomainDataTable.${d.id} lacks ` +
          `domainDevelopmentLevel/levelGroup — schema drift?`,
      );
    }
    out.push({ domainId: d.id, sortId: d.sortId, maxDevLevel, levelGroup });
  }
  if (out.length === 0) {
    throw new Error(`[${SCRIPT_TAG}] no factory domains found`);
  }
  return out;
}

// ── scene-data model ─────────────────────────────────────────────────────────

interface RawMine {
  itemId?: string;
  densityLevel?: number[];
}
interface RawRegion {
  sceneId?: string;
  mines?: RawMine[];
}
interface RawTotalFactoryRegions {
  regions?: RawRegion[];
}

/**
 * Output density (percent) of a mine at development level `dev`: the
 * value of the last `(devLevel, outputPercent)` stage whose level has
 * been reached. Stages are serialized as a flat pair array in ascending
 * stage order, e.g. `[1,0, 1,0, 1,50, 7,100]`. See the header CAVEAT on
 * below-max-dev semantics — at max dev (all we emit) this absolute
 * reading is the one that reproduces the panel-verified ore caps.
 */
function densityAt(pairs: readonly number[], dev: number): number {
  if (pairs.length % 2 !== 0) {
    throw new Error(
      `[${SCRIPT_TAG}] odd densityLevel array: [${pairs.join(",")}]`,
    );
  }
  let current = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    if (pairs[i] <= dev) current = pairs[i + 1];
  }
  return current;
}

/**
 * Final (maximum) stage percent of a schedule, ignoring 999-gated
 * permanently-unreachable stages (Wuling's permanently-low spots use a
 * 999 delta — those are BY DESIGN unreachable, not a warning). Used for
 * the "node not fully developed at max dev" warning.
 */
function finalReachablePercent(pairs: readonly number[]): number {
  let best = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    if (pairs[i] >= 999) break;
    if (pairs[i + 1] > best) best = pairs[i + 1];
  }
  return best;
}

interface CapEntry {
  ratePerMinute: number;
  /** densityPercent → spot count (scene-derived mix). */
  mix: Map<number, number>;
  /**
   * Set when a `MANUAL_CAP_OVERRIDES` value replaced the scene-derived
   * rate. `computed` is the (wrong) value the scene data yielded — kept
   * for the generated comment and the divergence tripwire.
   */
  override?: { computed: number };
}

interface DomainCaps {
  domainId: string;
  sortId: number;
  maxDevLevel: number;
  /** itemId → cap entry (scene-derived rate + mix, optional override). */
  caps: Map<string, CapEntry>;
}

function computeCaps(
  scene: RawTotalFactoryRegions,
  domains: DomainInfo[],
  minerRates: Map<string, number>,
): DomainCaps[] {
  const byScene = new Map<string, DomainInfo>();
  for (const d of domains) {
    for (const lid of d.levelGroup) byScene.set(lid, d);
  }

  const out = new Map<string, DomainCaps>(
    domains.map((d) => [
      d.domainId,
      {
        domainId: d.domainId,
        sortId: d.sortId,
        maxDevLevel: d.maxDevLevel,
        caps: new Map(),
      },
    ]),
  );
  const skippedScenes = new Map<string, number>();
  const unmineable = new Map<string, number>();
  const underDeveloped: string[] = [];

  for (const region of scene.regions ?? []) {
    const sceneId = region.sceneId ?? "";
    const mines = region.mines ?? [];
    if (mines.length === 0) continue;
    const domain = byScene.get(sceneId);
    if (!domain) {
      // Test scenes, dungeons, and any level outside every factory
      // domain's levelGroup — not part of a region's mining output.
      skippedScenes.set(
        sceneId,
        (skippedScenes.get(sceneId) ?? 0) + mines.length,
      );
      continue;
    }
    const domainCaps = out.get(domain.domainId)!;
    for (const mine of mines) {
      const itemId = mine.itemId;
      if (typeof itemId !== "string" || itemId.length === 0) {
        throw new Error(
          `[${SCRIPT_TAG}] mine without itemId in scene ${sceneId}`,
        );
      }
      const rate = minerRates.get(itemId);
      if (rate === undefined) {
        // No miner supports this item (1.4: the 3 acid-gas vents exist
        // in the scene but no extractor lists them as mineable —
        // presumably future content). Skip with a warning instead of
        // failing the whole extraction.
        unmineable.set(itemId, (unmineable.get(itemId) ?? 0) + 1);
        continue;
      }
      const density = densityAt(mine.densityLevel ?? [], domain.maxDevLevel);
      const finalStage = finalReachablePercent(mine.densityLevel ?? []);
      if (density < finalStage) {
        underDeveloped.push(
          `${itemId} (scene ${sceneId}): density ${density}% < final stage ` +
            `${finalStage}% at max dev ${domain.maxDevLevel} — schedule ` +
            `[${(mine.densityLevel ?? []).join(",")}]`,
        );
      }
      // Density scale: ore purity runs 0–100 (100 = high purity), gas
      // purity runs 0–50 (50 = high purity = full base rate; 25 = low =
      // half). Verified in-game 1.4 against gas-vent output timing.
      const densityScale = isGasItem(itemId) ? 50 : 100;
      let entry = domainCaps.caps.get(itemId);
      if (!entry) {
        entry = { ratePerMinute: 0, mix: new Map() };
        domainCaps.caps.set(itemId, entry);
      }
      entry.ratePerMinute += (rate * density) / densityScale;
      entry.mix.set(density, (entry.mix.get(density) ?? 0) + 1);
    }
  }

  if (skippedScenes.size > 0) {
    const listed = [...skippedScenes.entries()]
      .map(([s, n]) => `${s} (${n})`)
      .join(", ");
    console.log(
      `[${SCRIPT_TAG}] skipped mines outside factory domains: ${listed}`,
    );
  }
  if (unmineable.size > 0) {
    const listed = [...unmineable.entries()]
      .map(([i, n]) => `${i} (${n} spot(s))`)
      .join(", ");
    console.warn(
      `[${SCRIPT_TAG}] WARNING: mine items with no supporting miner in ` +
        `FactoryMinerTable/FactoryGasMinerTable — skipped: ${listed}`,
    );
  }
  for (const w of underDeveloped) {
    console.warn(
      `[${SCRIPT_TAG}] WARNING: node not fully developed at max dev — ${w}`,
    );
  }

  const result = [...out.values()].sort((a, b) => a.sortId - b.sortId);
  if (result.every((d) => d.caps.size === 0)) {
    throw new Error(
      `[${SCRIPT_TAG}] no mines matched any factory domain — scene data ` +
        `and TableCfg out of sync?`,
    );
  }
  for (const d of result) {
    if (d.caps.size === 0) {
      console.warn(
        `[${SCRIPT_TAG}] WARNING: ${d.domainId} has no mines — its raws ` +
          `will default to unlimited (scene data older than the domain?)`,
      );
    }
    for (const [itemId, entry] of d.caps) {
      if (!Number.isInteger(entry.ratePerMinute)) {
        console.warn(
          `[${SCRIPT_TAG}] WARNING: non-integer cap ${entry.ratePerMinute}` +
            `/min for ${d.domainId}/${itemId}`,
        );
      }
    }
  }
  return result;
}

/**
 * Overlay `MANUAL_CAP_OVERRIDES` onto the scene-derived caps, in place.
 *
 * For each override this stamps `entry.override.computed` with the value
 * the scene data produced (so the emitter can show "scene data yields …")
 * and then replaces the rate. The tripwire logs:
 *   - a WARNING while the override and the computed value disagree (the
 *     expected steady state — documents that we're patching a data gap);
 *   - a NOTE to DELETE the override once they match (the refreshed data
 *     now reproduces it) so the map self-retires instead of masking drift.
 */
function applyManualOverrides(domains: DomainCaps[]): void {
  for (const d of domains) {
    const overrides = MANUAL_CAP_OVERRIDES.get(d.domainId);
    if (!overrides) continue;
    for (const [itemId, value] of overrides) {
      const entry = d.caps.get(itemId);
      const computed = entry?.ratePerMinute ?? 0;
      if (Math.abs(computed - value) < 1e-9) {
        console.warn(
          `[${SCRIPT_TAG}] NOTE: manual override ${d.domainId}/${itemId} ` +
            `= ${value}/min now matches the scene-derived value — the data ` +
            `has caught up; DELETE this entry from MANUAL_CAP_OVERRIDES.`,
        );
      } else {
        console.warn(
          `[${SCRIPT_TAG}] WARNING: manual override ${d.domainId}/${itemId} ` +
            `= ${value}/min replaces scene-derived ${computed}/min ` +
            `(panel-verified value kept — extractable data lacks the 1.4 ` +
            `Wuling expansion nodes).`,
        );
      }
      if (entry) {
        entry.ratePerMinute = value;
        entry.override = { computed };
      } else {
        d.caps.set(itemId, {
          ratePerMinute: value,
          mix: new Map(),
          override: { computed },
        });
      }
    }
  }
}

// ── data-file emitter ────────────────────────────────────────────────────────

/** `22×100% + 10×50%` style density-mix summary, densest first. */
function fmtMix(mix: Map<number, number>): string {
  return [...mix.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([density, spots]) => `${spots}\u00d7${density}%`)
    .join(" + ");
}

function emitDataFile(domains: DomainCaps[]): string {
  const header = `// AUTO-GENERATED — do not hand-edit. Run \`pnpm run extract:raw-caps\` to regenerate.
//
// Per-region default raw-material caps (items/min): each region's maximum
// mining output at max Regional Development Level. Derived entirely from
// the game data: mining spots + per-spot density schedules, region
// membership + max dev level, and the base 20/min per-spot rate.
// Spot-count comments show the density mix
// at max dev. Ore purity runs on a 100-scale (100% = high purity, 50% =
// low); gas purity runs on a 50-scale (50% = high purity = full rate,
// 25% = low = half rate) — verified in-game (1.4).
//
// A few values are PANEL-VERIFIED MANUAL OVERRIDES (flagged inline): the
// 1.4 "Homecoming" Wuling gas vents + new-region nodes aren't in the
// extractable scene data, so those caps are read off the in-game region
// panel instead of counted. They self-retire once the data catches up
// (the extractor warns to remove them). See MANUAL_CAP_OVERRIDES in
// scripts/extract-raw-caps.ts.
//
// Items without an entry — Burdo-Muck, liquids, any future non-rig raw —
// have no default cap and stay unlimited unless the user sets one.
// \`App.tsx\` seeds \`rawMaterialCaps\` from this map; a user override for
// the same (item, region) always wins.

import { DomainId, ItemId } from "@/types/constants";

`;

  const entries = domains
    .filter((d) => d.caps.size > 0)
    .map((d) => {
      const domainRef = `DomainId.${idToEnumKey(d.domainId)}`;
      const capLines = [...d.caps.entries()]
        .sort(([a], [b]) => a.localeCompare(b, "en-US"))
        .map(([itemId, entry]) => {
          const comment = entry.override
            ? `manual override (1.4 Wuling): panel-verified; scene data ` +
              `yields ${entry.override.computed}` +
              (entry.mix.size ? ` (${fmtMix(entry.mix)})` : "")
            : fmtMix(entry.mix);
          return (
            `      [ItemId.${idToEnumKey(itemId)}, ${entry.ratePerMinute}],` +
            ` // ${comment}`
          );
        })
        .join("\n");
      return `  [\n    ${domainRef},\n    new Map<ItemId, number>([\n${capLines}\n    ]),\n  ],`;
    })
    .join("\n");

  const block =
    `export const defaultRawCapsByDomain: ReadonlyMap<\n` +
    `  DomainId,\n` +
    `  ReadonlyMap<ItemId, number>\n` +
    `> = new Map([\n${entries}\n]);\n`;

  return header + block;
}

// ── main ─────────────────────────────────────────────────────────────────────

export function runIfAvailable(): void {
  const scene = findSceneFile();
  if (scene) {
    run(scene);
  } else if (fs.existsSync(OUT_PATH)) {
    console.warn(`[${SCRIPT_TAG}] Skipped: missing ${SCENE_FILE}. Keeping src/data/raw-caps.ts.`);
  } else {
    sceneFileMissingError();
  }
}

export function run(sceneFilePath = findSceneFile() ?? sceneFileMissingError()): void {
  ensureDataDir(SCRIPT_TAG);

  console.log(
    `[${SCRIPT_TAG}] Scene data: ${path.relative(DATA_DIR, sceneFilePath)}`,
  );

  const scene = readJson<RawTotalFactoryRegions>(sceneFilePath);
  const minerRates = computeMinerRates();
  const domains = computeDomainInfos();
  const caps = computeCaps(scene, domains, minerRates);
  applyManualOverrides(caps);

  writeStable(OUT_PATH, toLF(emitDataFile(caps)));

  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, OUT_PATH)}`);
  for (const d of caps) {
    for (const [itemId, entry] of [...d.caps.entries()].sort(([a], [b]) =>
      a.localeCompare(b, "en-US"),
    )) {
      console.log(
        `  ${d.domainId} (dev ${d.maxDevLevel})  ${itemId.padEnd(24)} ` +
          `${String(entry.ratePerMinute).padStart(5)}/min  (${fmtMix(entry.mix)})`,
      );
    }
  }
}
