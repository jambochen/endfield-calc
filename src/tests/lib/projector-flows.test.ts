import { solveLP } from "@/lib/lp-solver";
import { projectorFlows } from "@/types/projector";
import { expect, test } from "vitest";
import { facilities, items, recipes } from "@/data";
import {
  mapPlanToFlowBinFused,
  mapPlanToFlowBinFusedSeparated,
} from "@/components/mappers/bin-fused-mapper";
import { mapPlanToFlowMerged } from "@/components/mappers/merged-mapper";
import { calculateProductionPlan } from "@/lib/calculator";
import { createTargetSinkId } from "@/lib/node-keys";
import { computeNodeByproducts } from "@/lib/plan-helpers";
import type { Recipe } from "@/types";
import type { FlowNodeData } from "@/types/flow";
import { FacilityId, ItemId, RecipeId } from "@/types/constants";

const mixed = RecipeId.FORMATION_MAGIC_HUI_ITEM_COPPER_HUI_1_MAGIC_SPAWNER_2_AND_FORMATION_MAGIC_MING_ITEM_COPPER_MING_1_WITH_ITEM_XIRANITE_MING;
const levelFour = RecipeId.FORMATION_MAGIC_MING_ITEM_COPPER_MING_4;
const roster = recipes.filter((r) => r.id === mixed || r.id === levelFour);
const targets = [
  { itemId: ItemId.ITEM_COPPER_MING, rate: 12 },
  { itemId: ItemId.ITEM_COPPER_HUI, rate: 6 },
];
const targetRates = new Map(targets.map(({ itemId, rate }) => [itemId, rate]));
const rawMaterials = new Set([
  ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE,
]);

test("a pinned L-Cuprium recipe leaves only the T-Cuprium lane active on the bipolar forge", async () => {
  const plan = await calculateProductionPlan(targets, items, roster, facilities, {
    rawMaterials,
    recipeOverrides: new Map([[ItemId.ITEM_COPPER_MING, levelFour]]),
  });
  expect(plan.lpStatus).toBe("ok");
  expect(plan.nodes.get(levelFour)).toMatchObject({ facilityCount: 4 });
  expect(plan.nodes.get(mixed)).toMatchObject({
    facilityCount: 1,
    recipe: { outputs: [{ itemId: ItemId.ITEM_COPPER_HUI, amount: expect.closeTo(1, 3) }] },
  });
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ productionRate: expect.closeTo(30, 3) });
});

test("the per-recipe view connects a shared forge to each of its target sinks", async () => {
  const plan = await calculateProductionPlan(targets, items, roster, facilities, { rawMaterials });
  const flow = mapPlanToFlowMerged(plan, items, facilities, targetRates);
  for (const { itemId, rate } of targets) {
    const edge = flow.edges.find((e) => e.source === mixed && e.target === createTargetSinkId(itemId));
    expect(edge?.data?.flowRate).toBeCloseTo(rate, 3);
  }
});

test("two independently loaded projections producing the same item contribute one combined flow", async () => {
  // Each square supports 30/min. A 45/min target needs both lanes running
  // on one forge, with its shared Xiragen intake still at 6/min.
  const feed = { itemId: ItemId.ITEM_COPPER_NUGGET, amount: 5 };
  const product = { itemId: ItemId.ITEM_COPPER_MING, amount: 5 };
  const recipe: Recipe = {
    id: mixed,
    facilityId: FacilityId.MAGIC_SPAWNER_2,
    craftingTime: 10,
    ...projectorFlows({
      mode: "independent", fuel: { itemId: ItemId.ITEM_GAS_XIRANITE, amount: 1 },
      lanes: [{ feed, product, group: 0 }, { feed, product, group: 1 }],
    }),
  };
  const plan = await calculateProductionPlan(
    [{ itemId: product.itemId, rate: 45 }], items, [recipe], facilities, { rawMaterials },
  );
  expect(plan.nodes.get(mixed)).toMatchObject({
    facilityCount: 1,
    recipe: { outputs: [{ itemId: product.itemId, amount: expect.closeTo(7.5, 3) }] },
  });
  expect(plan.nodes.get(product.itemId)).toMatchObject({ productionRate: expect.closeTo(45, 3) });
  expect(plan.nodes.get(feed.itemId)).toMatchObject({ productionRate: expect.closeTo(45, 3) });
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ productionRate: expect.closeTo(6, 3) });
  expect(plan.bins[0].externalOutputs).toMatchObject([{ itemId: product.itemId, rate: expect.closeTo(45, 3) }]);
});

test.each([
  ["Recipe View", mapPlanToFlowBinFused],
  ["Facility View", mapPlanToFlowBinFusedSeparated],
] as const)("%s shows a projector's loaded co-output and omits its idle lane", async (_, map) => {
  const plan = await calculateProductionPlan(targets, items, roster, facilities, { rawMaterials });
  const flow = map(plan, items, roster, facilities, targetRates);
  const bin = plan.bins.find((b) => b.recipeIds.includes(mixed))!;
  const card = flow.nodes.find((n) => n.id === bin.id || n.id === `${bin.id}-bldg0`)!;
  const { productionNode } = card.data as FlowNodeData;
  expect(productionNode.item.id).toBe(ItemId.ITEM_COPPER_HUI);
  expect(productionNode.targetRate).toBeCloseTo(6, 3);
  expect(computeNodeByproducts(productionNode, items).map(({ item, rate }) => [item.id, rate]))
    .toEqual([[ItemId.ITEM_COPPER_MING, expect.closeTo(12, 3)]]);
});

test("layout reserves the displayed co-output rows on individual forge cards", async () => {
  const { getLayoutedElements } = await import("@/lib/layout");
  const plan = await calculateProductionPlan(targets, items, roster, facilities, { rawMaterials });
  const flow = mapPlanToFlowBinFusedSeparated(plan, items, roster, facilities, targetRates);
  const card = flow.nodes.find(n => n.id.includes(mixed))!;
  for (const aligned of [false, true]) {
    const layout = await getLayoutedElements(flow.nodes, flow.edges, "RIGHT", aligned);
    const placed = layout.nodes.find(n => n.id === card.id)!;
    // One co-output adds a name, a rate line and a top margin to the card.
    expect(placed.height).toBeGreaterThanOrEqual(169);
  }
});

test("a proportional projector scales all materials together while its fuel follows operating sets", async () => {
  const recipe: Recipe = {
    id: mixed, facilityId: FacilityId.MAGIC_SPAWNER_2, craftingTime: 60, facilitiesPerRun: 2,
    ...projectorFlows({
      mode: "proportional",
      feeds: [{ itemId: ItemId.ITEM_COPPER_NUGGET, amount: 10 }],
      products: [
        { itemId: ItemId.ITEM_COPPER_MING, amount: 10 },
        { itemId: ItemId.ITEM_COPPER_HUI, amount: 4 },
      ],
      fuel: { itemId: ItemId.ITEM_GAS_XIRANITE, amount: 6 },
    }),
  };
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate: 5 }, { itemId: ItemId.ITEM_COPPER_HUI, rate: 2 }],
    items, [recipe], facilities, { rawMaterials },
  );
  expect(plan.lpStatus).toBe("ok");
  expect(plan.nodes.get(mixed)).toMatchObject({ facilityCount: 2 });
  for (const [id, rate] of [[ItemId.ITEM_COPPER_NUGGET, 5], [ItemId.ITEM_COPPER_MING, 5],
    [ItemId.ITEM_COPPER_HUI, 2], [ItemId.ITEM_GAS_XIRANITE, 6]] as const) {
    expect(plan.nodes.get(id)).toMatchObject({ productionRate: expect.closeTo(rate, 3) });
  }
});

test.each([
  [ItemId.ITEM_GAS_INERT, 0, 1],
  [ItemId.ITEM_GAS_INERT, 0, 2],
  [ItemId.ITEM_COPPER_NUGGET, 5, 1],
  [ItemId.ITEM_GAS_XIRANITE, 1, 1],
] as const)("a half-loaded proportional projector charges catalyst %s with ingredient rate %i and %i facilities per set", async (catalyst, ingredient, facilitiesPerRun) => {
  const product = ItemId.ITEM_COPPER_MING;
  const upkeep = 3 * facilitiesPerRun;
  const recipe: Recipe = {
    id: mixed, facilityId: FacilityId.MAGIC_SPAWNER_2, craftingTime: 60, facilitiesPerRun,
    ...projectorFlows({
      mode: "proportional",
      feeds: [{ itemId: ItemId.ITEM_COPPER_NUGGET, amount: 10 }],
      products: [{ itemId: product, amount: 10 }],
      fuel: { itemId: ItemId.ITEM_GAS_XIRANITE, amount: 1 },
    }),
  };
  const plan = await calculateProductionPlan([{ itemId: product, rate: 5 }], items, [recipe], facilities, {
    rawMaterials: new Set([...rawMaterials, catalyst]),
    rawCaps: new Map([[catalyst, upkeep - 1 + ingredient]]),
    gasSustain: { drains: new Map([[recipe.facilityId, { itemId: catalyst, ratePerMinute: 6 }]]) },
  });
  expect(plan.nodes.get(catalyst)).toMatchObject({ productionRate: expect.closeTo(upkeep + ingredient, 3) });
  expect(plan.nodes.get(mixed)).toMatchObject({
    facilityCount: facilitiesPerRun, catalyst: { ratePerMinute: 6, upkeepPerMin: expect.closeTo(upkeep, 3), ingredientPerMin: expect.closeTo(ingredient, 3) },
  });
  expect(plan.warnings.some(w => w.kind === "raw-over-cap")).toBe(true);
});


test("a chain cannot enter the LP with a missing endpoint capacity", async () => {
  const recipe: Recipe = {
    id: mixed, facilityId: FacilityId.MAGIC_SPAWNER_2, craftingTime: 60,
    chainEndpointLoads: [0.5],
    ...projectorFlows({
      mode: "independent",
      lanes: [{ feed: { itemId: ItemId.ITEM_COPPER_NUGGET, amount: 10 },
        product: { itemId: ItemId.ITEM_COPPER_MING, amount: 10 }, group: 1 }],
      fuel: { itemId: ItemId.ITEM_GAS_XIRANITE, amount: 1 },
    }),
  };
  await expect(solveLP({
    recipes: [recipe], rawMaterials, costlessRaws: new Set(),
    facilityMap: new Map(facilities.map(facility => [facility.id, facility])),
    itemConstraints: new Map([[ItemId.ITEM_COPPER_MING, { type: "min", rhs: 5 }]]),
  })).rejects.toThrow(`Invalid chain endpoint capacity for ${mixed} group 1`);
});
