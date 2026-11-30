import { projectorFlows, type Projector, type OutputLane } from "../../src/types/projector";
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
import { existsSync } from "node:fs";
import { readJson, readJsonWithHashIdsAsStrings } from "./io";
import { tablePath } from "./paths";

/** Align the same conversion at two projection depths. Ambiguous or missing
 * counterparts cannot form a same-mode layout. Preserve interior lane order.
 */
export function matchProjectionLanes(interior: OutputLane<string>[], endpoint: OutputLane<string>[]) {
  if (!interior.length || interior.length !== endpoint.length) return;
  const remaining = new Set(endpoint);
  const pairs = [];
  for (const lane of interior) {
    const matches = endpoint.filter(other => other.group === lane.group &&
      other.feed.itemId === lane.feed.itemId && other.product.itemId === lane.product.itemId);
    if (matches.length !== 1 || !remaining.delete(matches[0])) return;
    pairs.push({ interior: lane, endpoint: matches[0] });
  }
  return pairs;
}

function endpointFraction(pairs: NonNullable<ReturnType<typeof matchProjectionLanes>>) {
  const { interior, endpoint } = pairs[0];
  const full = interior.product.amount;
  const end = endpoint.product.amount;
  if (!(full > 0 && end > 0)) return;
  if (pairs.every(pair => pair.endpoint.product.amount * full === pair.interior.product.amount * end &&
      pair.endpoint.feed.amount * full === pair.interior.feed.amount * end)) return end / full;
}

export const GROUP_A_ALLOWLIST: ReadonlySet<string> = new Set([
  "loader_1",
  "pump_1",
  "pump_2",
  "liquid_cleaner_1",
  "unloader_1",
  "gas_pump_1",
  "vaporizer_1",
]);

/** Projectors have physical ports but no machine craft group. */
function readFormationProjectors(): Record<string, RawFormationProjector> {
  const file = tablePath("FactoryFormationStakeTable");
  return existsSync(file) ? readJson(file) : {};
}

export function readPortOnlyFacilities(projectors = readFormationProjectors()): Set<string> {
  const facilities = new Set([...GROUP_A_ALLOWLIST, ...Object.keys(projectors)]);
  if (existsSync(tablePath("WonderStageTable"))) facilities.add("wonder_supply_port_1");
  return facilities;
}

interface RawFormationProjector {
  consumeItem: string;
  consumeRate: number;
  selectableFormationIds: string[];
  ranges: Array<{ depth: number; width: number; x: number; z: number }>;
}

interface RawFormationTransfer {
  formationId: string;
  fromItemId: string;
  toItemId: string;
  transferChances: number[];
}

/**
 * A projected array can convert material passing along parallel belts. The
 * unconverted material is returned to the belt, so this recipe carries
 * only the net material consumption in the production graph.
 */
function readFormations(projectors: Record<string, RawFormationProjector>) {
  const formations = new Map<
    string,
    Pick<AutoRecipe, "facilityId" | "inputs" | "outputs" | "craftingTime" | "formulaGroupId" | "projector" | "facilitiesPerRun"> & { sourceFormationIds: string[] }
  >();
  if (Object.keys(projectors).length === 0) return formations;
  const combinations = readJson<Record<string, { sourceFormationIds: string[]; targetFormationId: string }>>(
    tablePath("FactoryFormationCombinationTable"),
  );
  const transfers = readJson<Record<string, RawFormationTransfer>>(tablePath("FactoryFormationTransferTable"));
  const { facFormationEffectInterval } = readJson<{ facFormationEffectInterval: number }>(tablePath("FactoryConst"));
  const craftingTime = facFormationEffectInterval / 1000;
  const beltItemsPerMinute = 30;
  for (const transfer of Object.values(transfers)) {
    const sources = Object.values(combinations).find(
      (entry) => entry.targetFormationId === transfer.formationId,
    )?.sourceFormationIds ?? [transfer.formationId];
    const projector = Object.entries(projectors).find(([, entry]) =>
      entry.ranges.length === 1 && sources.every((id) => entry.selectableFormationIds.includes(id)),
    );
    if (!projector) continue;
    const [facilityId, config] = projector;
    const { width, depth } = config.ranges[0];
    const parallelBelts = Math.min(width, depth);
    for (const [index, chance] of transfer.transferChances.entries()) {
      const level = index + 1;
      const facilitiesPerRun = sources.length * level;
      const converted =
        (parallelBelts * beltItemsPerMinute * craftingTime * chance) /
        (60 * 10000);
      formations.set(`formation_${transfer.formationId}_${transfer.toItemId}_${level}`, {
        facilityId,
        ...projectorFlows({
          mode: "proportional",
          feeds: [{ itemId: transfer.fromItemId, amount: converted }],
          products: [{ itemId: transfer.toItemId, amount: converted }],
          fuel: { itemId: config.consumeItem, amount: facilitiesPerRun * config.consumeRate * craftingTime / 60 },
        }),
        craftingTime,
        facilitiesPerRun,
        sourceFormationIds: sources,
        formulaGroupId: `group_${facilityId}_${transfer.formationId.replaceAll("_", "-")}`,
      });
    }
  }
  return formations;
}

interface RawMachineRecipe {
  id: string;
  machineId: string;
  ingredients?: Array<{ group?: Array<{ id: string; count?: number }> }>;
  outcomes?: Array<{ group?: Array<{ id: string; count?: number }> }>;
  byproduct?: { id: string; count: number; prob: number };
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
  combinedFormulaDescIds?: string[];
  /** Provenance — only `"machine-craft"` recipes have `formulaGroupId`. */
  source: "machine-craft" | "fluid-consume";
  /**
   * 1.4+: non-zero when the recipe requires a vaporizer gas environment
   * (upstream `gasEnv`). Undefined when absent or 0 — recipes.ts only
   * emits the field for env-gated recipes.
   */
  gasEnv?: number;
  projector?: Projector<string>;
  chainEndLoadLoss?: number;
  chainEndpointLoads?: number[];
  coveredByLayout?: string;
  facilitiesPerRun?: number;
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
  const projectorTable = readFormationProjectors();
  const autoFacilityIds = readPortOnlyFacilities(projectorTable);
  for (const r of Object.values(machineCraft)) {
    if (r.machineId) autoFacilityIds.add(r.machineId);
  }
  for (const k of Object.keys(fluidConsume)) {
    autoFacilityIds.add(k);
  }

  // 2. Recipes: machine-craft entries whose machineId ∈ facility set.
  const autoRecipes: AutoRecipe[] = [];
  const formationsByRecipe = readFormations(projectorTable);
  const bipolarLanes = new Map<string, Array<{ recipe: AutoRecipe; sourceModes: string[] }>>();
  for (const r of Object.values(machineCraft)) {
    if (!r.machineId || !autoFacilityIds.has(r.machineId)) continue;
    const formation = formationsByRecipe.get(r.id);
    // Upstream lists these recipes under the balancer for display.
    if (r.id.startsWith("formation_") && !formation) continue;
    const outputs = flattenGroups(r.outcomes);
    if (r.byproduct?.id && r.byproduct.prob > 0) {
      // A craft rolls either its primary outcome or the byproduct.
      const chance = r.byproduct.prob / 100;
      for (const output of outputs) output.amount *= 1 - chance;
      outputs.push({ itemId: r.byproduct.id, amount: r.byproduct.count * chance });
    }
    const recipe: AutoRecipe = {
      id: r.id,
      inputs: flattenGroups(r.ingredients),
      outputs,
      facilityId: r.machineId,
      craftingTime: r.progressRound,
      formulaGroupId: r.formulaGroupId,
      formulaDescId: r.formulaDesc?.id,
      source: "machine-craft",
      ...formation,
    };
    if (typeof r.gasEnv === "number" && r.gasEnv !== 0) {
      recipe.gasEnv = r.gasEnv;
    }
    autoRecipes.push(recipe);
    if (!formation || !formation.facilitiesPerRun || formation.facilitiesPerRun > 2) continue;
    for (const [facilityId, projector] of Object.entries(projectorTable)) {
      if (projector.ranges.length !== 2 ||
          !formation.sourceFormationIds.every((id) => projector.selectableFormationIds.includes(id))) continue;
      const [firstRange, secondRange] = projector.ranges;
      const firstLanes = Math.min(firstRange.width, firstRange.depth);
      const secondLanes = Math.min(secondRange.width, secondRange.depth);
      if (firstLanes !== secondLanes) continue;
      // A second forge rotated 180° and translated by the sum of
      // the two offsets swaps the projected squares. Both squares
      // gain a second projection without using the same forge origin.
      if (formation.facilitiesPerRun === 2 &&
          firstRange.x + secondRange.x === 0 && firstRange.z + secondRange.z === 0) continue;
      const baseRange = projectorTable[formation.facilityId].ranges[0];
      const baseLanes = Math.min(baseRange.width, baseRange.depth);
      const converted = formation.outputs[0].amount * (firstLanes + secondLanes) / baseLanes;
      const bipolar: AutoRecipe = {
        ...recipe,
        id: `${r.id}_${facilityId}`,
        facilityId,
        formulaGroupId: `group_${facilityId}_normal`,
        ...projectorFlows({
          mode: "proportional",
          feeds: [{ itemId: formation.inputs[0].itemId, amount: converted }],
          products: [{ itemId: formation.outputs[0].itemId, amount: converted }],
          fuel: { itemId: projector.consumeItem, amount: formation.facilitiesPerRun * projector.consumeRate * formation.craftingTime / 60 },
        }),
      };
      // Two level-one L/T sets have the same yield as one level-two
      // L/T set. Keep the overlapping layout when it enables E-Arrays.
      if (formation.facilitiesPerRun === 1 || formation.sourceFormationIds.length > 1) {
        autoRecipes.push(bipolar);
      }
      const key = `${facilityId}:${formation.facilitiesPerRun}`;
      const lanes = bipolarLanes.get(key) ?? [];
      lanes.push({ recipe: bipolar, sourceModes: formation.sourceFormationIds });
      bipolarLanes.set(key, lanes);
    }
  }

  for (const lanes of bipolarLanes.values()) {
    lanes.sort((a, b) => a.recipe.id.localeCompare(b.recipe.id));
    for (const [index, { recipe: first, sourceModes }] of lanes.entries()) {
      for (const { recipe: second, sourceModes: otherModes } of lanes.slice(index + 1)) {
        if (first.outputs[0].itemId === second.outputs[0].itemId) continue;
        if (first.facilitiesPerRun === 2 && sourceModes.length === 1 && otherModes.length === 1) continue;
        const shareCapacity = sourceModes.length === otherModes.length &&
          sourceModes.every((mode) => otherModes.includes(mode));
        const fraction = shareCapacity ? 1 : 0.5;
        autoRecipes.push({
          ...first,
          id: `${first.id}_and_${second.outputs[0].itemId}`,
          ...projectorFlows({
            mode: "independent", fuel: first.projector!.fuel,
            lanes: [first, second].map((source, index) => ({
              feed: { ...source.inputs[0], amount: source.inputs[0].amount * fraction },
              product: { ...source.outputs[0], amount: source.outputs[0].amount * fraction },
              group: shareCapacity ? 0 : index,
            })),
          }),
          formulaDescId: undefined,
          combinedFormulaDescIds: [first.formulaDescId, second.formulaDescId]
            .filter((id): id is string => id !== undefined),
        });
      }
    }
  }

  const singleAreaRecipes = autoRecipes.filter((recipe) => formationsByRecipe.has(recipe.id));
  const sourceModesByArea = new Map(singleAreaRecipes.map((recipe) => [
    recipe.id, formationsByRecipe.get(recipe.id)!.sourceFormationIds,
  ]));
  const recipesByArray = new Map<string, AutoRecipe>();
  const mixedAreas: AutoRecipe[] = [];
  const transfersByMixedArea = new Map<string, string[]>();
  for (const recipe of singleAreaRecipes) {
    const key = `${recipe.formulaGroupId}:${recipe.facilitiesPerRun}`;
    const other = recipesByArray.get(key);
    if (!other) {
      recipesByArray.set(key, recipe);
      continue;
    }
    const mixed = {
      ...other,
      id: `${other.id}_with_${recipe.outputs[0].itemId}`,
      ...projectorFlows({
        mode: "independent", fuel: other.projector!.fuel,
        lanes: [other, recipe].map(source => ({ feed: source.inputs[0], product: source.outputs[0], group: 0 })),
      }),
      formulaDescId: undefined,
      combinedFormulaDescIds: [other.formulaDescId, recipe.formulaDescId]
        .filter((id): id is string => id !== undefined),
    };
    mixedAreas.push(mixed);
    transfersByMixedArea.set(mixed.id, [other.id, recipe.id]);
    sourceModesByArea.set(mixed.id, sourceModesByArea.get(other.id)!);
  }
  autoRecipes.push(...mixedAreas);
  const arrayRecipes = [...singleAreaRecipes, ...mixedAreas];
  const levelOneAreas = arrayRecipes.filter((recipe) => recipe.facilitiesPerRun === 1);
  const scaleArea = (recipe: AutoRecipe, lanes: number) => {
    const original = projectorTable[recipe.facilityId].ranges[0];
    const scale = lanes / Math.min(original.width, original.depth);
    const model = recipe.projector!;
    // A base transfer has one feed and product. Mixed areas already carry paired lanes.
    const area = model.mode === "independent" ? model.lanes :
      [{ feed: model.feeds[0], product: model.products[0], group: 0 }];
    return area.map(({ feed, product, group }) => ({
      feed: { ...feed, amount: feed.amount * scale },
      product: { ...product, amount: product.amount * scale },
      group,
    }));
  };
  for (const [facilityId, projector] of Object.entries(projectorTable)) {
    if (projector.ranges.length !== 2) continue;
    const [firstRange, secondRange] = projector.ranges;
    for (const [index, first] of levelOneAreas.entries()) {
      for (const second of levelOneAreas.slice(index + 1)) {
        if (first.formulaGroupId === second.formulaGroupId ||
            !(first.projector?.mode === "independent" || second.projector?.mode === "independent")) continue;
        const modes = [first, second].flatMap((recipe) => sourceModesByArea.get(recipe.id)!);
        if (!modes.every((mode) => projector.selectableFormationIds.includes(mode))) continue;
        const areas = [
          scaleArea(first, Math.min(firstRange.width, firstRange.depth)),
          scaleArea(second, Math.min(secondRange.width, secondRange.depth)),
        ];
        autoRecipes.push({
          ...first,
          id: `${first.id}_${facilityId}_and_${second.id}`,
          facilityId,
          formulaGroupId: `group_${facilityId}_normal`,
          ...projectorFlows({
            mode: "independent", fuel: { itemId: projector.consumeItem, amount: projector.consumeRate * first.craftingTime / 60 },
            lanes: areas.flatMap((area, group) => area.map(lane => ({ ...lane, group }))),
          }),
          formulaDescId: undefined,
          combinedFormulaDescIds: [first, second].flatMap((recipe) =>
            recipe.combinedFormulaDescIds ?? (recipe.formulaDescId ? [recipe.formulaDescId] : []),
          ),
        });
      }
    }
  }
  const overlappedMixedAreas = mixedAreas.filter((recipe) => recipe.facilitiesPerRun === 2);
  for (const [facilityId, projector] of Object.entries(projectorTable)) {
    if (projector.ranges.length !== 2) continue;
    const [first, second] = projector.ranges;
    const lanes = Math.min(first.width, first.depth);
    if (lanes !== Math.min(second.width, second.depth) ||
        first.x * second.x + first.z * second.z !== 0 ||
        first.x ** 2 + first.z ** 2 !== second.x ** 2 + second.z ** 2 ||
        first.x ** 2 + first.z ** 2 <= Math.max(first.width, first.depth) ** 2) continue;
    const directMixedAreas = mixedAreas.filter((recipe) => recipe.facilitiesPerRun === 1);
    for (const center of overlappedMixedAreas) {
      const centerModes = sourceModesByArea.get(center.id)!;
      if (centerModes.length !== 2 || !centerModes.every((mode) => projector.selectableFormationIds.includes(mode))) continue;
      const sidePairs = overlappedMixedAreas
        .filter((side) => sourceModesByArea.get(side.id)!.length === 1)
        .map((side) => [side]);
      // Face the first slots toward one common square. The other slots
      // then point to distinct squares on opposite sides of the overlap.
      sidePairs.push(directMixedAreas.filter((side) =>
        sourceModesByArea.get(side.id)!.every((mode) => centerModes.includes(mode)),
      ));
      for (const sides of sidePairs) {
        if (sides.length === 0 || !sides.every((side) =>
          sourceModesByArea.get(side.id)!.every((mode) => projector.selectableFormationIds.includes(mode)),
        )) continue;
        const areaRecipes = [center, ...sides];
        const areas = areaRecipes.map((recipe) => scaleArea(recipe, lanes));
        autoRecipes.push({
          ...center,
          id: `${center.id}_${facilityId}_and_${sides.map(({ id }) => id).join("_and_")}`,
          facilityId,
          formulaGroupId: `group_${facilityId}_normal`,
          ...projectorFlows({
            mode: "independent", fuel: { itemId: projector.consumeItem, amount: 2 * projector.consumeRate * center.craftingTime / 60 },
            lanes: areas.flatMap((area, group) => area.map(lane => ({ ...lane, group }))),
          }),
          combinedFormulaDescIds: areaRecipes.flatMap((recipe) => recipe.combinedFormulaDescIds ?? []),
        });
      }
    }
  }
  const centralArrays = arrayRecipes.filter((recipe) =>
    recipe.facilitiesPerRun === 4 && sourceModesByArea.get(recipe.id)!.length === 1,
  );
  const sideArrays = arrayRecipes.filter((recipe) =>
    recipe.facilitiesPerRun === 2 && sourceModesByArea.get(recipe.id)!.length === 2,
  );
  for (const [facilityId, projector] of Object.entries(projectorTable)) {
    if (projector.ranges.length !== 2) continue;
    const [a, b] = projector.ranges;
    if (a.width !== b.width || a.depth !== b.depth || a.width !== a.depth) continue;
    const radiusSquared = a.x ** 2 + a.z ** 2;
    if (radiusSquared === 0 || radiusSquared !== b.x ** 2 + b.z ** 2 ||
        a.x * b.x + a.z * b.z !== 0) continue;

    // Four forges point into the central square. Pair their second
    // projections in two opposite corners by reversing the main and
    // side slots on alternating forges. Each corner gets two layers.
    const modeName = (area: AutoRecipe) => sourceModesByArea.get(area.id)!.join("_");
    const cornerModes = overlappedMixedAreas.filter(corner =>
      sourceModesByArea.get(corner.id)!.every(mode => projector.selectableFormationIds.includes(mode)),
    );
    // Each opposed pair links consecutive squares on a diagonal. The two
    // slots on every forge are independent, so an entire square can be set
    // to any mode, including Equilibrium with balanced L and T projections.
    const chainModes = arrayRecipes.flatMap(interior => {
      if (interior.projector?.mode !== "independent" || interior.facilitiesPerRun !== 4) return [];
      const end = cornerModes.find(area => area.formulaGroupId === interior.formulaGroupId);
      if (!end) return [];
      const area = scaleArea(interior, a.width);
      const endpoint = scaleArea(end, a.width);
      const pairs = matchProjectionLanes(area, endpoint);
      const fraction = pairs && endpointFraction(pairs);
      if (fraction === undefined) return [];
      return [{ interior, end, area, fraction }];
    });
    const mixedChainId = `formation_${facilityId}_straight_chain_mixed`;
    const hasMixedChain = radiusSquared > a.width ** 2 && chainModes.length > 1;
    // Single-transfer layouts can use a subset of a validated mixed area's lanes.
    const coveredAreas = new Set<string>();
    if (hasMixedChain) {
      for (const { interior, end } of chainModes) {
        for (const accepted of [interior, end]) {
          coveredAreas.add(accepted.id);
          for (const transfer of transfersByMixedArea.get(accepted.id)!) coveredAreas.add(transfer);
        }
      }
    }
    function coverage(...areas: AutoRecipe[]) {
      return areas.every(area => coveredAreas.has(area.id)) ? { coveredByLayout: mixedChainId } : {};
    }
    for (const center of centralArrays) {
      if (!sourceModesByArea.get(center.id)!.every(mode => projector.selectableFormationIds.includes(mode))) continue;
      if (center.projector?.mode === "independent") {
        const side = arrayRecipes.find((recipe) =>
          recipe.facilitiesPerRun === 2 && recipe.projector?.mode === "independent" &&
          recipe.formulaGroupId === center.formulaGroupId,
        );
        const pairs = side && matchProjectionLanes(scaleArea(center, a.width), scaleArea(side, 2 * a.width));
        if (side && pairs) {
          // A straight chain has n−1 interiors and two endpoints. Each
          // lane must lose the same proportion for one loss row to suffice.
          const fraction = endpointFraction(pairs);
          const first = pairs[0];
          if (fraction !== undefined && fraction < 1 && radiusSquared > a.width ** 2) {
            autoRecipes.push({
              ...center,
              ...coverage(center, side),
              id: `formation_${facilityId}_straight_chain_${modeName(center)}`,
              facilityId,
              formulaGroupId: `group_${facilityId}_normal`,
              facilitiesPerRun: 2,
              ...projectorFlows({
                mode: "independent", lanes: pairs.map(pair => pair.interior),
                fuel: { itemId: projector.consumeItem, amount: 2 * projector.consumeRate * center.craftingTime / 60 },
              }),
              chainEndLoadLoss: (first.interior.product.amount - first.endpoint.product.amount) / first.interior.product.amount,
            });
          }
          autoRecipes.push({
            ...center,
            ...coverage(center, side),
            id: `${center.id}_${facilityId}_same_mode`,
            facilityId,
            formulaGroupId: `group_${facilityId}_normal`,
            ...projectorFlows({
              mode: "independent",
              lanes: pairs.map(({ interior: { feed, product, group }, endpoint }) => ({
                feed: { ...feed, amount: feed.amount + endpoint.feed.amount },
                product: { ...product, amount: product.amount + endpoint.product.amount },
                group,
              })),
              fuel: { itemId: projector.consumeItem, amount: 4 * projector.consumeRate * center.craftingTime / 60 },
            }),
          });
        }
      }
      if (center.projector?.mode === "independent" && radiusSquared > a.width ** 2) {
        // Each corner receives two independently configured slots. Group
        // corners of the same mode with the center when applicable, keeping
        // one shared copper/Xiranite belt capacity per resulting mode.
        for (const [index, first] of cornerModes.entries()) {
          for (const second of cornerModes.slice(index)) {
            if (first.formulaGroupId === second.formulaGroupId &&
                (first.formulaGroupId === center.formulaGroupId || sourceModesByArea.get(first.id)!.length === 2)) continue;
            const areas = [center, first, second];
            const groups = new Map<string | undefined, number>();
            const lanes = new Map<string, OutputLane<string>>();
            for (const area of areas) {
              const group = groups.get(area.formulaGroupId) ?? groups.size;
              groups.set(area.formulaGroupId, group);
              const scaled = scaleArea(area, a.width);
              for (const { feed, product } of scaled) {
                const key = `${group}:${feed.itemId}:${product.itemId}`;
                const existing = lanes.get(key);
                if (existing) {
                  existing.feed.amount += feed.amount;
                  existing.product.amount += product.amount;
                } else {
                  lanes.set(key, { feed, product, group });
                }
              }
            }
            autoRecipes.push({
              ...center,
              ...coverage(...areas),
              id: `formation_${facilityId}_center_${modeName(center)}_corners_${modeName(first)}_and_${modeName(second)}`,
              facilityId,
              formulaGroupId: `group_${facilityId}_normal`,
              ...projectorFlows({
                mode: "independent",
                fuel: { itemId: projector.consumeItem, amount: 4 * projector.consumeRate * center.craftingTime / 60 },
                lanes: [...lanes.values()],
              }),
              combinedFormulaDescIds: [...new Set(areas.flatMap(area => area.combinedFormulaDescIds ?? []))],
            });
          }
        }
      }
      for (const side of sideArrays) {
        const sources = [
          ...sourceModesByArea.get(center.id)!,
          ...sourceModesByArea.get(side.id)!,
        ];
        if (!sources.every((id) => projector.selectableFormationIds.includes(id))) continue;
        const areaLanes = Math.min(a.width, a.depth);
        const areas = [scaleArea(center, areaLanes), scaleArea(side, 2 * areaLanes)];
        autoRecipes.push({
          ...center,
          ...coverage(center, side),
          id: `${center.id}_${facilityId}_with_${side.outputs.map(({ itemId }) => itemId).join("_and_")}`,
          facilityId,
          formulaGroupId: `group_${facilityId}_normal`,
          ...projectorFlows({
            mode: "independent", fuel: { itemId: projector.consumeItem, amount: 4 * projector.consumeRate * center.craftingTime / 60 },
            lanes: areas.flatMap((area, group) => area.map(lane => ({ ...lane, group }))),
          }),
          formulaDescId: undefined,
          combinedFormulaDescIds: [center, side].flatMap((recipe) =>
            recipe.combinedFormulaDescIds ?? (recipe.formulaDescId ? [recipe.formulaDescId] : []),
          ),
        });
      }
    }
    if (hasMixedChain) {
      const { interior } = chainModes[0];
      autoRecipes.push({
        ...interior,
        id: mixedChainId,
        facilityId,
        formulaGroupId: `group_${facilityId}_normal`,
        facilitiesPerRun: 2,
        ...projectorFlows({
          mode: "independent",
          fuel: { itemId: projector.consumeItem, amount: 2 * projector.consumeRate * interior.craftingTime / 60 },
          lanes: chainModes.flatMap((mode, group) => mode.area.map(lane => ({ ...lane, group }))),
        }),
        chainEndpointLoads: chainModes.map(mode => mode.fraction),
        combinedFormulaDescIds: chainModes.flatMap(mode => mode.interior.combinedFormulaDescIds ?? []),
      });
    }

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
