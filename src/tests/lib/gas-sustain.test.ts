/**
 * 1.4 gas sustain — the `gasSustain` machinery end to end: transmuter
 * catalyst-fuel folding (load-proportional, `rate × fc_r` per recipe),
 * vaporizer env-recipe injection + whole-building min-runs, the
 * coverage-ratio option, availability guards, and mapper rendering.
 *
 * Synthetic fixtures follow the repo convention (inline items/recipes
 * passed to `calculateProductionPlan`) with hand-computable numbers:
 *
 *   - transmuter: ore → nugget, 1/min per facility, burns 6 catalyst
 *     per minute per building at 100% duty (a fuel: 1 unit = 10 s of
 *     working time, so the charge scales with the fractional facility
 *     count)
 *   - grinder: ore → catalyst, 6/min per facility
 *   - oven: ore → powder, 1/min per facility, gasEnv 1 (needs an inert
 *     Gaseous Environment)
 *   - vaporizer: burns 6 inert gas / min, always-on, one per
 *     `machinesPerVaporizer` env machines
 */
import { describe, test, expect } from "vitest";
import { calculateProductionPlan } from "@/lib/calculator";
import { aggregateBinTotals } from "@/lib/plan-helpers";
import { calcRate } from "@/lib/utils";
import {
  mapPlanToFlowBinFused,
  mapPlanToFlowBinFusedSeparated,
} from "@/components/mappers/bin-fused-mapper";
import { mapPlanToFlowMerged } from "@/components/mappers/merged-mapper";
import { routeCatalystIntakeToTopHandle } from "@/components/flow/flow-utils";
import type { Edge } from "@xyflow/react";
import type {
  Facility,
  Item,
  ProductionDependencyGraph,
  Recipe,
} from "@/types";
import { FacilityId, ItemId, RecipeId } from "@/types/constants";
import type { SustainDrain } from "@/data/gas-sustain";
import {
  items as realItems,
  recipes as realRecipes,
  facilities as realFacilities,
  powerFuels as realPowerFuels,
  rawAvailabilityByDomain,
} from "@/data";
import { DomainId } from "@/types/constants";

// ── Synthetic fixtures ───────────────────────────────────────────────────────

const testItems: Item[] = [
  { id: ItemId.ITEM_IRON_ORE, tier: 1 },
  { id: ItemId.ITEM_IRON_NUGGET, tier: 2 },
  { id: ItemId.ITEM_IRON_POWDER, tier: 2 },
  { id: ItemId.ITEM_LIQUID_XIRANITE, tier: 2, isLiquid: true },
  { id: ItemId.ITEM_GAS_INERT, tier: 1, isGas: true },
];

const baseFacility = {
  category: 0,
  buffersIn: { belt: [], pipe: [] },
  buffersOut: { belt: [], pipe: [] },
  domains: [],
};

const transmuter: Facility = {
  ...baseFacility,
  id: FacilityId.TRANSMUTER_1,
  powerConsumption: 50,
  tier: 4,
};
const grinder: Facility = {
  ...baseFacility,
  id: FacilityId.GRINDER_1,
  powerConsumption: 20,
  tier: 1,
};
const oven: Facility = {
  ...baseFacility,
  id: FacilityId.XIRANITE_OVEN_1,
  powerConsumption: 100,
  tier: 2,
};
const vaporizer: Facility = {
  ...baseFacility,
  id: FacilityId.VAPORIZER_1,
  powerConsumption: 0,
  tier: 4,
  footprint: { width: 3, depth: 3 },
};
const testFacilities: Facility[] = [transmuter, grinder, oven, vaporizer];

const transRecipe: Recipe = {
  id: RecipeId.LIQUID_TRANSMUTER_1_GAS_GAS_WATER_1,
  inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 1 }],
  outputs: [{ itemId: ItemId.ITEM_IRON_NUGGET, amount: 1 }],
  facilityId: FacilityId.TRANSMUTER_1,
  craftingTime: 60, // 1/min per facility
};
const catalystRecipe: Recipe = {
  id: RecipeId.GRINDER_IRON_POWDER_1,
  inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 1 }],
  outputs: [{ itemId: ItemId.ITEM_LIQUID_XIRANITE, amount: 6 }],
  facilityId: FacilityId.GRINDER_1,
  craftingTime: 60, // 6/min per facility
};
// Second formula on the SAME drain facility (per-recipe fuel attribution).
const transRecipe2: Recipe = {
  id: RecipeId.LIQUID_TRANSMUTER_1_GAS_GAS_COPPER_1,
  inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 1 }],
  outputs: [{ itemId: ItemId.ITEM_IRON_POWDER, amount: 1 }],
  facilityId: FacilityId.TRANSMUTER_1,
  craftingTime: 60, // 1/min per facility
};
const envRecipe: Recipe = {
  id: RecipeId.XIRANITE_OVEN_XIRANITE_POWDER_2,
  inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 1 }],
  outputs: [{ itemId: ItemId.ITEM_IRON_POWDER, amount: 1 }],
  facilityId: FacilityId.XIRANITE_OVEN_1,
  craftingTime: 60, // 1/min per facility
  gasEnv: 1,
};

const drains: ReadonlyMap<FacilityId, SustainDrain> = new Map([
  [
    FacilityId.TRANSMUTER_1,
    { itemId: ItemId.ITEM_LIQUID_XIRANITE, ratePerMinute: 6 },
  ],
]);
const envs = new Map([
  [
    1,
    {
      gasItemId: ItemId.ITEM_GAS_INERT,
      ratePerMinute: 6,
      recipe: {
        id: RecipeId.VAPORIZE_ITEM_GAS_INERT,
        inputs: [{ itemId: ItemId.ITEM_GAS_INERT, amount: 6 }],
        outputs: [],
        facilityId: FacilityId.VAPORIZER_1,
        craftingTime: 60, // 6/min per always-on vaporizer
      } satisfies Recipe,
    },
  ],
]);

const RAWS: ReadonlySet<ItemId> = new Set([
  ItemId.ITEM_IRON_ORE,
  ItemId.ITEM_GAS_INERT,
]);

const getRecipeNode = (plan: ProductionDependencyGraph, id: RecipeId) => {
  const node = plan.nodes.get(id);
  if (!node || node.type !== "recipe") {
    throw new Error(`Recipe node not found: ${id}`);
  }
  return node;
};

/** Per-minute catalyst charged to a folded recipe node: folded input
 *  amount × craft rate × fractional facility count. */
const chargedCatalystPerMin = (node: ReturnType<typeof getRecipeNode>) => {
  const input = node.recipe.inputs.find(
    (i) => i.itemId === ItemId.ITEM_LIQUID_XIRANITE,
  );
  if (!input) throw new Error("catalyst input missing");
  return calcRate(input.amount, node.recipe.craftingTime) * node.facilityCount;
};

// ── Transmuter catalyst ──────────────────────────────────────────────────────

describe("gas sustain: transmuter catalyst", () => {
  test("fractional buildings: catalyst = rate × fc (load-proportional fuel)", async () => {
    // Target 2.5 nuggets/min → transmuter fc = 2.5 → the marginal
    // building duty-cycles at 50%, so catalyst = 6 × 2.5 = 15/min
    // (folded input stays the flat 6/craft) → grinder = 15/6 = 2.5
    // facilities. The fuel is NOT charged per placed building.
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_NUGGET, rate: 2.5 }],
      testItems,
      [transRecipe, catalystRecipe],
      testFacilities,
      { rawMaterials: RAWS, gasSustain: { drains, vaporizerEnvs: new Map() } },
    );

    expect(plan.lpStatus).toBe("ok");
    const trans = getRecipeNode(plan, transRecipe.id);
    expect(trans.facilityCount).toBeCloseTo(2.5, 3);

    // Folded catalyst input: 6 × 60/60 = 6/craft, load-independent.
    const catalystInput = trans.recipe.inputs.find(
      (i) => i.itemId === ItemId.ITEM_LIQUID_XIRANITE,
    );
    expect(catalystInput).toBeDefined();
    expect(catalystInput!.amount).toBeCloseTo(6, 3);
    // Total drain = 6 × fc = 6 × 2.5, proportional to load.
    const drainRate =
      calcRate(catalystInput!.amount, trans.recipe.craftingTime) *
      trans.facilityCount;
    expect(drainRate).toBeCloseTo(15, 3);

    const grinderNode = getRecipeNode(plan, catalystRecipe.id);
    expect(grinderNode.facilityCount).toBeCloseTo(2.5, 3);
  });

  test("integer buildings: charge = rate × N exactly", async () => {
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_NUGGET, rate: 2 }],
      testItems,
      [transRecipe, catalystRecipe],
      testFacilities,
      { rawMaterials: RAWS, gasSustain: { drains, vaporizerEnvs: new Map() } },
    );

    const trans = getRecipeNode(plan, transRecipe.id);
    expect(trans.facilityCount).toBeCloseTo(2, 3);
    const catalystInput = trans.recipe.inputs.find(
      (i) => i.itemId === ItemId.ITEM_LIQUID_XIRANITE,
    );
    expect(catalystInput!.amount).toBeCloseTo(6, 3);
    const grinderNode = getRecipeNode(plan, catalystRecipe.id);
    expect(grinderNode.facilityCount).toBeCloseTo(2, 3);
  });

  test("two formulas sharing the facility: catalyst = rate × fc_r PER RECIPE", async () => {
    // nugget 2.4 → fc 2.4 → 14.4/min and powder 2.0 → fc 2.0 → 12/min.
    // Each recipe is charged its own duty (Σ = 6 × 4.4 = 26.4), while
    // the PLACED building count (3 + 2 = 5) stays a pure aggregation
    // figure that never feeds back into the fuel charge.
    const plan = await calculateProductionPlan(
      [
        { itemId: ItemId.ITEM_IRON_NUGGET, rate: 2.4 },
        { itemId: ItemId.ITEM_IRON_POWDER, rate: 2.0 },
      ],
      testItems,
      [transRecipe, transRecipe2, catalystRecipe],
      testFacilities,
      { rawMaterials: RAWS, gasSustain: { drains, vaporizerEnvs: new Map() } },
    );

    expect(plan.lpStatus).toBe("ok");
    const n1 = getRecipeNode(plan, transRecipe.id);
    const n2 = getRecipeNode(plan, transRecipe2.id);
    expect(n1.facilityCount).toBeCloseTo(2.4, 3);
    expect(n2.facilityCount).toBeCloseTo(2.0, 3);

    // Per-recipe attribution: 6 × fc_r each — the popup number.
    expect(chargedCatalystPerMin(n1)).toBeCloseTo(14.4, 3);
    expect(chargedCatalystPerMin(n2)).toBeCloseTo(12, 3);

    // Totals: Σ = 6 × Σ fc_r = 26.4 → grinder 26.4/6 = 4.4, ore =
    // 2.4 + 2.0 + 4.4 = 8.8. Placements still aggregate to 5.
    const agg = aggregateBinTotals(plan, testFacilities, testItems, {
      ceilMode: true,
    });
    expect(agg.physicalPerFacility.get(FacilityId.TRANSMUTER_1)).toBe(5);
    expect(chargedCatalystPerMin(n1) + chargedCatalystPerMin(n2)).toBeCloseTo(
      26.4,
      3,
    );
    expect(getRecipeNode(plan, catalystRecipe.id).facilityCount).toBeCloseTo(
      4.4,
      3,
    );
    const ore = plan.nodes.get(ItemId.ITEM_IRON_ORE);
    if (!ore || ore.type !== "item") throw new Error("ore node missing");
    expect(ore.productionRate).toBeCloseTo(8.8, 3);
  });

  test("near-integer fc with an alternative producer: exact proportional charge, single solve", async () => {
    // Near-integer boundary with a live (but strictly worse)
    // alternative: the alt burns 3 ore/nugget; the transmuter burns
    // 1 ore + 1 ore worth of catalyst per nugget (6 catalyst = one
    // grinder-craft of 1 ore), so the LP keeps the whole load on the
    // transmuter. The charge must be the exact fractional
    // 6 × 3.05 = 18.3 — no ceil top-up to 24, no feedback loop.
    const altNugget: Recipe = {
      id: RecipeId.XIRANITE_OVEN_XIRANITE_POWDER_1,
      inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 3 }],
      outputs: [{ itemId: ItemId.ITEM_IRON_NUGGET, amount: 1 }],
      facilityId: FacilityId.XIRANITE_OVEN_1,
      craftingTime: 60, // 1/min per facility, no gasEnv
    };
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_NUGGET, rate: 3.05 }],
      testItems,
      [transRecipe, altNugget, catalystRecipe],
      testFacilities,
      { rawMaterials: RAWS, gasSustain: { drains, vaporizerEnvs: new Map() } },
    );

    expect(plan.lpStatus).toBe("ok");
    const nugget = plan.nodes.get(ItemId.ITEM_IRON_NUGGET);
    if (!nugget || nugget.type !== "item") throw new Error("nugget missing");
    expect(nugget.productionRate).toBeCloseTo(3.05, 3);

    // The transmuter must actually be selected (cheaper per nugget than
    // the 3-ore alternative including the catalyst) — without this the
    // exact-charge assertion below would pass vacuously if solver
    // economics ever drift toward full offload.
    const trans = getRecipeNode(plan, transRecipe.id);
    expect(trans.facilityCount).toBeCloseTo(3.05, 3);
    expect(chargedCatalystPerMin(trans)).toBeCloseTo(18.3, 3);
  });

  test("separated Facility View: catalyst and ingredient both load-proportional per building", async () => {
    // Mirrors the real Xiragen case: the catalyst item is ALSO a base
    // ingredient (4/min per building) on top of the 6/min fuel. Target
    // 2.4 nuggets → fc 2.4 → 3 placed buildings (loads 1, 1, 0.4).
    // Each building's top "catalyst" edge reads its duty share (6, 6,
    // 2.4 — the partial building only burns fuel while working); the
    // left ingredient edge scales with load the same way (4, 4, 1.6).
    //
    // The ingredient amount (4) deliberately DIVERGES from the real
    // roster recipe sharing this id (1 at recipes.ts:2052): the
    // ingredient/upkeep boundary comes from the plan's catalyst
    // contract, never from a base-roster lookup — synthetic fixtures
    // need no alignment with real data.
    const mergedIngredientRecipe: Recipe = {
      id: RecipeId.LIQUID_TRANSMUTER_1_GAS_GAS_XIRANITE_1,
      inputs: [{ itemId: ItemId.ITEM_LIQUID_XIRANITE, amount: 4 }],
      outputs: [{ itemId: ItemId.ITEM_IRON_NUGGET, amount: 1 }],
      facilityId: FacilityId.TRANSMUTER_1,
      craftingTime: 60, // 1/min per facility
    };
    // Downstream consumer so the transmuter is an INTERMEDIATE node in
    // every view (target-producing singleton bins fold into the target
    // sink in the fused view, which has no catalyst handle).
    const downstreamRecipe: Recipe = {
      id: RecipeId.XIRANITE_OVEN_XIRANITE_POWDER_1,
      inputs: [{ itemId: ItemId.ITEM_IRON_NUGGET, amount: 1 }],
      outputs: [{ itemId: ItemId.ITEM_IRON_POWDER, amount: 1 }],
      facilityId: FacilityId.XIRANITE_OVEN_1,
      craftingTime: 60, // 1/min per facility, no gasEnv
    };
    const recipes = [mergedIngredientRecipe, downstreamRecipe, catalystRecipe];
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_POWDER, rate: 2.4 }],
      testItems,
      recipes,
      testFacilities,
      { rawMaterials: RAWS, gasSustain: { drains, vaporizerEnvs: new Map() } },
    );
    expect(plan.lpStatus).toBe("ok");
    // Sanity: folded intake = ingredient 4×2.4 + catalyst 6×2.4, and
    // the plan's catalyst contract carries that exact decomposition.
    const trans = getRecipeNode(plan, mergedIngredientRecipe.id);
    expect(trans.facilityCount).toBeCloseTo(2.4, 3);
    const foldedIntake = trans.recipe.inputs.find(
      (i) => i.itemId === ItemId.ITEM_LIQUID_XIRANITE,
    )!;
    expect(
      calcRate(foldedIntake.amount, trans.recipe.craftingTime) *
        trans.facilityCount,
    ).toBeCloseTo(9.6 + 14.4, 3);
    expect(trans.catalyst).toBeDefined();
    expect(trans.catalyst!.itemId).toBe(ItemId.ITEM_LIQUID_XIRANITE);
    expect(trans.catalyst!.ratePerMinute).toBeCloseTo(6, 3);
    expect(trans.catalyst!.upkeepPerMin).toBeCloseTo(14.4, 3);
    expect(trans.catalyst!.ingredientPerMin).toBeCloseTo(9.6, 3);

    // `assertFlowIntegrity` throws in test mode — reaching the
    // assertions below proves integrity.
    const separated = mapPlanToFlowBinFusedSeparated(
      plan,
      testItems,
      recipes,
      testFacilities,
      new Map(),
      false,
    );
    type EdgeData = { flowRate?: number; itemId?: string };
    const instances = separated.nodes
      .filter((n) => {
        const pn = (n.data as { productionNode?: { facility?: { id: string } } })
          .productionNode;
        return n.type === "productionNode" && pn?.facility?.id === FacilityId.TRANSMUTER_1;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(instances).toHaveLength(3);
    const intakeOf = (nodeId: string, handle: "catalyst" | "left") => {
      let sum = 0;
      for (const e of separated.edges) {
        if (e.target !== nodeId) continue;
        const d = e.data as EdgeData | undefined;
        if (d?.itemId !== ItemId.ITEM_LIQUID_XIRANITE) continue;
        const isCatalyst = e.targetHandle === "catalyst";
        if ((handle === "catalyst") === isCatalyst) sum += d?.flowRate ?? 0;
      }
      return sum;
    };
    const expectedCatalyst = [6, 6, 2.4];
    const expectedIngredient = [4, 4, 1.6];
    instances.forEach((inst, i) => {
      expect(intakeOf(inst.id, "catalyst")).toBeCloseTo(expectedCatalyst[i], 3);
      expect(intakeOf(inst.id, "left")).toBeCloseTo(expectedIngredient[i], 3);
    });
    // The partial-load building is the last instance; its fuel share
    // is its duty (2.4), not a flat 6.
    expect(
      (instances[2].data as { isPartialLoad?: boolean }).isPartialLoad,
    ).toBe(true);

    // View parity: fused + merged aggregate catalyst-handle totals are
    // unchanged by the per-instance map (14.4 = 6 × 2.4 fc each).
    const catalystHandleTotal = (edges: typeof separated.edges) =>
      edges.reduce((s, e) => {
        const d = e.data as EdgeData | undefined;
        return e.targetHandle === "catalyst" &&
          d?.itemId === ItemId.ITEM_LIQUID_XIRANITE
          ? s + (d?.flowRate ?? 0)
          : s;
      }, 0);
    expect(catalystHandleTotal(separated.edges)).toBeCloseTo(14.4, 3);
    const fused = mapPlanToFlowBinFused(
      plan,
      testItems,
      recipes,
      testFacilities,
      new Map(),
      false,
    );
    expect(catalystHandleTotal(fused.edges)).toBeCloseTo(14.4, 3);
    const merged = mapPlanToFlowMerged(
      plan,
      testItems,
      testFacilities,
      new Map(),
      false,
    );
    expect(catalystHandleTotal(merged.edges)).toBeCloseTo(14.4, 3);
  });

  test("empty drains disable folding entirely", async () => {
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_NUGGET, rate: 2.5 }],
      testItems,
      [transRecipe, catalystRecipe],
      testFacilities,
      {
        rawMaterials: RAWS,
        gasSustain: { drains: new Map(), vaporizerEnvs: new Map() },
      },
    );
    const trans = getRecipeNode(plan, transRecipe.id);
    expect(
      trans.recipe.inputs.find(
        (i) => i.itemId === ItemId.ITEM_LIQUID_XIRANITE,
      ),
    ).toBeUndefined();
    // No catalyst demand → the grinder never runs.
    expect(plan.nodes.has(catalystRecipe.id)).toBe(false);
  });
});

// ── Vaporizer environments ───────────────────────────────────────────────────

describe("gas sustain: vaporizer environments", () => {
  test("whole vaporizers per coverage group: ceil(5 machines / 4) = 2", async () => {
    // Target 4.5 powder/min → oven N = 4.5 → 5 placed machines →
    // vaporizers = ceil(5/4) = 2, always-on → 12 inert gas/min.
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_POWDER, rate: 4.5 }],
      testItems,
      [envRecipe],
      testFacilities,
      {
        rawMaterials: RAWS,
        gasSustain: { drains: new Map(), vaporizerEnvs: envs },
      },
    );

    expect(plan.lpStatus).toBe("ok");
    expect(plan.warnings.map((w) => w.kind)).not.toContain(
      "gas-env-unavailable",
    );
    const vap = getRecipeNode(plan, RecipeId.VAPORIZE_ITEM_GAS_INERT);
    expect(vap.facilityCount).toBeCloseTo(2, 3);

    // Gas draw feeds the raw pickup: 2 vaporizers × 6/min.
    const gasNode = plan.nodes.get(ItemId.ITEM_GAS_INERT);
    expect(gasNode?.type).toBe("item");
    if (gasNode?.type === "item") {
      expect(gasNode.productionRate).toBeCloseTo(12, 3);
    }

    // The vaporizer facility lands in the physical aggregates.
    const agg = aggregateBinTotals(plan, testFacilities, testItems, {
      ceilMode: true,
    });
    expect(agg.physicalPerFacility.get(FacilityId.VAPORIZER_1)).toBe(2);
  });

  test("machinesPerVaporizer = 1 → one vaporizer per machine", async () => {
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_POWDER, rate: 4.5 }],
      testItems,
      [envRecipe],
      testFacilities,
      {
        rawMaterials: RAWS,
        gasSustain: {
          drains: new Map(),
          vaporizerEnvs: envs,
          machinesPerVaporizer: 1,
        },
      },
    );
    const vap = getRecipeNode(plan, RecipeId.VAPORIZE_ITEM_GAS_INERT);
    expect(vap.facilityCount).toBeCloseTo(5, 3);
  });

  test("unsuppliable env gas: recipe still runs, warning emitted, no vaporizer", async () => {
    // gas_inert is neither raw nor producible → the injection guard
    // skips the vaporize recipe; the env recipe itself still solves
    // (honest best-effort) and the plan carries the warning.
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_POWDER, rate: 2 }],
      testItems,
      [envRecipe],
      testFacilities,
      {
        rawMaterials: new Set([ItemId.ITEM_IRON_ORE]),
        gasSustain: { drains: new Map(), vaporizerEnvs: envs },
      },
    );

    expect(plan.lpStatus).toBe("ok");
    expect(plan.nodes.has(RecipeId.VAPORIZE_ITEM_GAS_INERT)).toBe(false);
    const warning = plan.warnings.find(
      (w) => w.kind === "gas-env-unavailable",
    );
    expect(warning).toBeDefined();
    if (warning?.kind === "gas-env-unavailable") {
      expect(warning.env).toBe(1);
      expect(warning.gasItemId).toBe(ItemId.ITEM_GAS_INERT);
    }
  });

  test("mappers render the vaporizer as an env sink; Facility View splits per building", async () => {
    // 4.5 powder → 5 env machines → 2 vaporizers (ratio 4).
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_POWDER, rate: 4.5 }],
      testItems,
      [envRecipe],
      testFacilities,
      {
        rawMaterials: RAWS,
        gasSustain: { drains: new Map(), vaporizerEnvs: envs },
      },
    );

    // `assertFlowIntegrity` throws in test mode — reaching the
    // assertions below proves integrity in each view.

    // Recipe View: ONE aggregate env sink, typed `envSink`, carrying the
    // buffed machines keyed on FORMULA (the oven's env recipe), NOT a
    // bare facility.
    const fused = mapPlanToFlowBinFused(
      plan,
      testItems,
      [envRecipe],
      testFacilities,
      new Map(),
      false,
    );
    const sinkId = `disposal-${RecipeId.VAPORIZE_ITEM_GAS_INERT}`;
    const envNode = fused.nodes.find((n) => n.id === sinkId);
    expect(envNode?.type).toBe("envSink");
    const envData = envNode!.data as unknown as {
      facilityCount: number;
      env: number;
      vaporizeRecipeId: string;
      covered: { facility: { id: string }; recipe: { id: string }; buildings: number }[];
    };
    expect(envData.facilityCount).toBe(2);
    expect(envData.env).toBe(1);
    expect(envData.vaporizeRecipeId).toBe(RecipeId.VAPORIZE_ITEM_GAS_INERT);
    expect(envData.covered).toHaveLength(1);
    expect(envData.covered[0].recipe.id).toBe(envRecipe.id);
    expect(envData.covered[0].facility.id).toBe(FacilityId.XIRANITE_OVEN_1);
    expect(envData.covered[0].buildings).toBe(5); // ceil(4.5)

    // Facility View: ONE node PER vaporizer building (2), each covering
    // its representative slice of the 5 buffed machines (⌈5/2⌉ = 3, then
    // 2), keyed on formula.
    const separated = mapPlanToFlowBinFusedSeparated(
      plan,
      testItems,
      [envRecipe],
      testFacilities,
      new Map(),
      false,
    );
    const envUnits = separated.nodes.filter((n) => n.type === "envSink");
    expect(envUnits).toHaveLength(2);
    const perUnitIntake = envUnits.reduce((sum, node) => sum + Number(node.data.intakeRate), 0);
    expect(perUnitIntake).toBeCloseTo(12, 3);
    expect(perUnitIntake).toBeCloseTo(Number(envNode!.data.intakeRate), 3);

    function totalsByUse(flow: typeof fused) {
      const nodes = new Map(flow.nodes.map(node => [node.id, node]));
      // A folded target represents both the producing recipe and delivery to the user.
      // Its incoming edges are ingredients; its target delivery has no drawn edge.
      const totals = new Map<string, number>();
      for (const edge of flow.edges) {
        const sink = nodes.get(edge.target);
        const purpose = sink?.type === "targetSink" && sink.data.productionInfo ? "productionNode" : sink?.type;
        const key = [edge.sourceHandle, purpose].join("/");
        totals.set(key, (totals.get(key) ?? 0) + Number(edge.data?.flowRate));
      }
      for (const node of flow.nodes) {
        if (node.type === "targetSink" && node.data.productionInfo) {
          totals.set((node.data.item as Item).id + "/targetSink", Number(node.data.targetRate));
        }
      }
      return totals;
    }
    const aggregate = totalsByUse(fused);
    const perBuilding = totalsByUse(separated);
    expect(new Set(perBuilding.keys())).toEqual(new Set(aggregate.keys()));
    for (const [use, rate] of aggregate) expect(perBuilding.get(use)).toBeCloseTo(rate, 3);
    type CB = { facility: { id: string }; index: number; total: number; nodeId?: string };
    for (const u of envUnits) {
      const d = u.data as unknown as {
        facilityCount: number;
        coveredBuildings: CB[];
      };
      expect(d.facilityCount).toBe(1);
      // Facility View lists individual BUILDINGS (i/N), not aggregates,
      // each on the buffed facility with a valid index/total + node id.
      expect(d.coveredBuildings.length).toBeGreaterThan(0);
      for (const b of d.coveredBuildings) {
        expect(b.facility.id).toBe(FacilityId.XIRANITE_OVEN_1);
        expect(b.total).toBe(5); // ceil(4.5)
        expect(b.index).toBeGreaterThanOrEqual(0);
        expect(b.index).toBeLessThan(5);
        expect(typeof b.nodeId).toBe("string"); // linkable
      }
    }
    // Balanced partition covers all 5 buildings, each exactly once.
    const allBuildings = envUnits.flatMap(
      (u) => (u.data as unknown as { coveredBuildings: CB[] }).coveredBuildings,
    );
    expect(allBuildings).toHaveLength(5);
    expect(new Set(allBuildings.map((b) => b.index)).size).toBe(5); // no dup
    // Balanced: 5 across 2 units → 3 + 2, no empty unit.
    const sizes = envUnits
      .map((u) => (u.data as unknown as { coveredBuildings: CB[] }).coveredBuildings.length)
      .sort();
    expect(sizes).toEqual([2, 3]);
    // Per-unit ids are distinct building instances.
    expect(new Set(envUnits.map((n) => n.id)).size).toBe(2);

    // Merged (legacy bf=0): ONE aggregate env sink.
    const merged = mapPlanToFlowMerged(
      plan,
      testItems,
      testFacilities,
      new Map(),
      false,
    );
    expect(merged.nodes.find((n) => n.id === sinkId)?.type).toBe("envSink");
  });
});

// ── Env-coverage pricing (first-solve tie rows) ──────────────────────────────

describe("gas sustain: env-coverage pricing", () => {
  test("env-gated route pays its gas share from the FIRST solve", async () => {
    // Two producers of the same product at equal ore cost:
    //   - plain oven recipe: 1/min per facility (4 buildings for 4/min)
    //   - env-gated transmuter recipe: 2/min per facility (2 buildings)
    // Without the `envCoverage` tie rows the first solve prices the env
    // route at ZERO gas (min-runs only appear after packing, and are
    // then sunk cost), so the buildings pass picks the env route — and
    // the plan pays vaporizer gas the plain route avoids. With the tie
    // rows the env route costs its fractional vaporizer share up front
    // (2 machines / 4 per unit × 6 gas = 3 gas/min > 0) and loses the
    // rawCost pass outright.
    const plainRecipe: Recipe = {
      id: RecipeId.XIRANITE_OVEN_XIRANITE_POWDER_1,
      inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 1 }],
      outputs: [{ itemId: ItemId.ITEM_IRON_NUGGET, amount: 1 }],
      facilityId: FacilityId.XIRANITE_OVEN_1,
      craftingTime: 60, // 1/min per facility
    };
    const envAltRecipe: Recipe = {
      id: RecipeId.LIQUID_TRANSMUTER_1_GAS_GAS_WATER_1,
      inputs: [{ itemId: ItemId.ITEM_IRON_ORE, amount: 1 }],
      outputs: [{ itemId: ItemId.ITEM_IRON_NUGGET, amount: 1 }],
      facilityId: FacilityId.TRANSMUTER_1,
      craftingTime: 30, // 2/min per facility — wins on buildings
      gasEnv: 1,
    };
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_NUGGET, rate: 4 }],
      testItems,
      [plainRecipe, envAltRecipe],
      testFacilities,
      {
        rawMaterials: RAWS,
        // No catalyst drain — isolate the env-coverage pricing.
        gasSustain: { drains: new Map(), vaporizerEnvs: envs },
      },
    );

    expect(plan.lpStatus).toBe("ok");
    const plain = getRecipeNode(plan, plainRecipe.id);
    expect(plain.facilityCount).toBeCloseTo(4, 3);
    expect(plan.nodes.has(envAltRecipe.id)).toBe(false);
    expect(plan.nodes.has(RecipeId.VAPORIZE_ITEM_GAS_INERT)).toBe(false);
  });
});

// ── Real 1.4 data ────────────────────────────────────────────────────────────

describe("gas sustain: real 1.4 data", () => {
  const WULING_RAWS = rawAvailabilityByDomain.get(DomainId.DOMAIN_2)!;

  test("gas_copper_enr2 plan: both envs vaporized, catalyst = 6 × fractional transmuter count", async () => {
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_GAS_COPPER_ENR2, rate: 10 }],
      realItems,
      // Keep the original production path to exercise this regression.
      realRecipes.filter((recipe) => recipe.facilityId !== FacilityId.MAGIC_BALANCER_1),
      realFacilities,
      { rawMaterials: WULING_RAWS },
    );

    expect(plan.lpStatus).toBe("ok");
    expect(plan.invalidCycles).toEqual([]);

    // The Gas Reactor Globe's recipe is acid-env-gated (env 3); the
    // purifier's enr recipe used upstream is inert-gated (env 1). Both
    // vaporize recipes must run at ≥ 1 whole always-on unit.
    const vapAcid = getRecipeNode(plan, RecipeId.VAPORIZE_ITEM_GAS_ACID);
    expect(vapAcid.facilityCount).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(Math.round(vapAcid.facilityCount))).toBe(true);
    const vapInert = getRecipeNode(plan, RecipeId.VAPORIZE_ITEM_GAS_INERT);
    expect(vapInert.facilityCount).toBeGreaterThanOrEqual(1);

    // Catalyst exactness, PER RECIPE: each transmuter_1 recipe burns
    // 6/min × its own FRACTIONAL fc (covers the self-feed formula too),
    // so the facility total is 6 × Σ fc_r — bounded above by 6 × the
    // placed building count, never charged up to it.
    const agg = aggregateBinTotals(plan, realFacilities, realItems, {
      ceilMode: true,
    });
    const placed = agg.physicalPerFacility.get(FacilityId.TRANSMUTER_1) ?? 0;
    expect(placed).toBeGreaterThan(0);
    let drained = 0;
    let fractional = 0;
    for (const node of plan.nodes.values()) {
      if (node.type !== "recipe") continue;
      if (node.recipe.facilityId !== FacilityId.TRANSMUTER_1) continue;
      if (!(node.facilityCount > 0)) continue;
      const catalystInput = node.recipe.inputs.find(
        (i) => i.itemId === ItemId.ITEM_LIQUID_XIRANITE,
      );
      if (!catalystInput) continue;
      const drainedR =
        calcRate(catalystInput.amount, node.recipe.craftingTime) *
        node.facilityCount;
      expect(drainedR).toBeCloseTo(6 * node.facilityCount, 1);
      drained += drainedR;
      fractional += node.facilityCount;
    }
    expect(drained).toBeCloseTo(6 * fractional, 2);
    expect(drained).toBeLessThanOrEqual(6 * placed + 1e-6);
  });

  test("Forge-of-the-Sky fragmentation: cap 12 plan fits 12 placements (user-reported)", async () => {
    // User-reported 1.4 regression: this exact pre-1.4 plan
    // (battery_5 9.564 + copper_enr_cmpt 3.25 + xiranite_enr_powder
    // 12.968 + bottled_rec_hp_5 5.5, power sustain on) fit a 12-Forge
    // limit; the gas-era optimum kept the FRACTIONAL oven count under
    // 12 (≈11.83) but split it 9.67 + 2.16 across two recipes — 13
    // PLACEMENTS. The loop's fragmentation-aware cap tightening must
    // shrink the LP row until the placement count fits (the LP offloads
    // the marginal production to the Solid-Gas Transmuting Unit).
    const targets = [
      { itemId: ItemId.ITEM_PROC_BATTERY_5, rate: 9.564 },
      { itemId: ItemId.ITEM_COPPER_ENR_CMPT, rate: 3.25 },
      { itemId: ItemId.ITEM_XIRANITE_ENR_POWDER, rate: 12.968 },
      { itemId: ItemId.ITEM_BOTTLED_REC_HP_5, rate: 5.5 },
    ];
    const plan = await calculateProductionPlan(
      targets,
      realItems,
      realRecipes,
      realFacilities,
      {
        rawMaterials: WULING_RAWS,
        powerSustain: { fuels: realPowerFuels },
        facilityCaps: new Map([[FacilityId.XIRANITE_OVEN_1, 12]]),
      },
    );

    expect(plan.lpStatus).toBe("ok");
    const agg = aggregateBinTotals(plan, realFacilities, realItems, {
      ceilMode: true,
    });
    expect(
      agg.physicalPerFacility.get(FacilityId.XIRANITE_OVEN_1),
    ).toBeLessThanOrEqual(12);
    expect(
      plan.warnings.find(
        (w) =>
          w.kind === "facility-over-cap" &&
          w.facilityId === FacilityId.XIRANITE_OVEN_1,
      ),
    ).toBeUndefined();
    // All four targets still met (ε-tolerant per the integer snap).
    for (const t of targets) {
      const node = plan.nodes.get(t.itemId);
      expect(node?.type).toBe("item");
      if (node?.type === "item") {
        expect(node.productionRate).toBeGreaterThanOrEqual(t.rate - 1e-3);
      }
    }
  });

  test("plans without gas recipes are untouched by the sustain machinery", async () => {
    // A pure Valley-style solid chain: no transmuters, no env recipes —
    // the sustain code paths must be inert (no vaporize nodes, no
    // catalyst items, no extra warnings).
    const plan = await calculateProductionPlan(
      [{ itemId: ItemId.ITEM_IRON_CMPT, rate: 30 }],
      realItems,
      realRecipes,
      realFacilities,
      { rawMaterials: rawAvailabilityByDomain.get(DomainId.DOMAIN_1)! },
    );
    expect(plan.lpStatus).toBe("ok");
    for (const node of plan.nodes.values()) {
      if (node.type !== "recipe") continue;
      expect(node.recipe.facilityId).not.toBe(FacilityId.VAPORIZER_1);
    }
    expect(
      plan.warnings.find((w) => w.kind === "gas-env-unavailable"),
    ).toBeUndefined();
  });
});

// ── routeCatalystIntakeToTopHandle (direct) ─────────────────────────────────
//
// The merged branch (catalyst item is ALSO a base ingredient) must prefer
// retagging WHOLE edges that exactly cover the catalyst portion — retag is
// lossless, a split adds an edge. Field case: inbound {30 whole-producer,
// 6 top-up} with a 6/min catalyst portion split the 30 into 24 + 6 and
// left the 6 top-up on the ingredient handle (3 edges where 2 suffice).

describe("routeCatalystIntakeToTopHandle", () => {
  const itemById = new Map<ItemId, Item>([
    [ItemId.ITEM_LIQUID_XIRANITE, { id: ItemId.ITEM_LIQUID_XIRANITE, tier: 2, isLiquid: true }],
  ]);
  const mkEdge = (id: string, rate: number): Edge => ({
    id,
    source: `src-${id}`,
    target: "consumer",
    data: { itemId: ItemId.ITEM_LIQUID_XIRANITE, flowRate: rate },
  });
  const route = (edges: Edge[], ingredientRate: number): Edge[] => {
    let n = 100;
    routeCatalystIntakeToTopHandle(
      edges,
      new Map([
        ["consumer", { itemId: ItemId.ITEM_LIQUID_XIRANITE, ingredientRate }],
      ]),
      itemById,
      false,
      () => `e${n++}`,
    );
    return edges;
  };
  const rate = (e: Edge): number =>
    (e.data as { flowRate?: number }).flowRate ?? 0;

  test("exact single: the whole top-up edge retags, the whole-producer edge stays intact", () => {
    // {30, 6}, ingredient 30 → catalyst portion 6. The 6 edge must go to
    // the top handle WHOLE; the 30 edge must not be split.
    const edges = route([mkEdge("a", 30), mkEdge("b", 6)], 30);

    expect(edges).toHaveLength(2); // no split, no clone
    const top = edges.filter((e) => e.targetHandle === "catalyst");
    expect(top).toHaveLength(1);
    expect(top[0].id).toBe("b");
    expect(rate(top[0])).toBeCloseTo(6, 6);
    const left = edges.filter((e) => e.targetHandle !== "catalyst");
    expect(left).toHaveLength(1);
    expect(rate(left[0])).toBeCloseTo(30, 6);
  });

  test("exact pair: two edges summing to the portion retag whole", () => {
    // {30, 4, 2}, ingredient 30 → portion 6 = 4 + 2.
    const edges = route([mkEdge("a", 30), mkEdge("b", 4), mkEdge("c", 2)], 30);

    expect(edges).toHaveLength(3);
    const top = edges.filter((e) => e.targetHandle === "catalyst");
    expect(top.map((e) => e.id).sort()).toEqual(["b", "c"]);
    expect(rate(edges.find((e) => e.id === "a")!)).toBeCloseTo(30, 6);
    expect(edges.find((e) => e.id === "a")!.targetHandle).toBeUndefined();
  });

  test("fallback: single inbound edge covering both portions still splits at the boundary", () => {
    // {10}, ingredient 4 → portion 6: no exact subset — the lossless
    // split (4 left + 6 cloned top) is the only representation.
    const edges = route([mkEdge("a", 10)], 4);

    expect(edges).toHaveLength(2);
    const top = edges.filter((e) => e.targetHandle === "catalyst");
    expect(top).toHaveLength(1);
    expect(rate(top[0])).toBeCloseTo(6, 6);
    const left = edges.filter((e) => e.targetHandle !== "catalyst");
    expect(left).toHaveLength(1);
    expect(rate(left[0])).toBeCloseTo(4, 6);
  });

  test("pure catalyst (ingredientRate 0): all edges retag, none split", () => {
    const edges = route([mkEdge("a", 12), mkEdge("b", 6)], 0);

    expect(edges).toHaveLength(2);
    expect(edges.every((e) => e.targetHandle === "catalyst")).toBe(true);
  });
});
