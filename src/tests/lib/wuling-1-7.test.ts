import { expect, test } from "vitest";
import { facilities, items, recipes } from "@/data";
import { calculateProductionPlan } from "@/lib/calculator";
import { FacilityId, ItemId, RecipeId } from "@/types/constants";

const basicProjectorRecipes = recipes.filter((recipe) => recipe.facilityId !== FacilityId.MAGIC_SPAWNER_2);

// One input yields three outputs per two-second cycle. Thirty inputs
// and one full shredder therefore attain both lower bounds at 90/min.
test.each([
  [ItemId.ITEM_CORP_SUGARCANE_1, ItemId.ITEM_INGREDIENT_SUGAR_1],
  [ItemId.ITEM_PLANT_SP_1, ItemId.ITEM_INGREDIENT_FLOUR_1],
  [ItemId.ITEM_PLANT_SP_2, ItemId.ITEM_INGREDIENT_PAPRIKA_1],
  [ItemId.ITEM_CORP_POTATO_1, ItemId.ITEM_INGREDIENT_STARCH_1],
  [ItemId.ITEM_BYPRODUCT_POTATO_1, ItemId.ITEM_BYPRODUCT_POTATO_MOSS_1],
  [ItemId.ITEM_BYPRODUCT_BEAN_1, ItemId.ITEM_BYPRODUCT_BEAN_MOSS_1],
])("one shredder converts 30 %s into 90 %s per minute", async (feed, product) => {
  const plan = await calculateProductionPlan([{ itemId: product, rate: 90 }],
    items, recipes, facilities, { rawMaterials: new Set([feed]) });
  expect(plan.lpStatus).toBe("ok");
  expect(plan.nodes.get(feed)).toMatchObject({ productionRate: expect.closeTo(30, 3) });
  expect(plan.nodes.get(product)).toMatchObject({ productionRate: expect.closeTo(90, 3) });
  expect(plan.bins.map(bin => [bin.facilityId, bin.buildingCount])).toEqual([[FacilityId.GRINDER_1, 1]]);
});

// Each pool cycle consumes one water and one solid per unit. Fodder
// gets three units of its solid feed per leaf or shell from the shredder.
test.each([
  [ItemId.ITEM_CORP_CANOLAFLOWER_1, ItemId.ITEM_INGREDIENT_OIL_1, 30],
  [ItemId.ITEM_BYPRODUCT_POTATO_1, ItemId.ITEM_RANCH_FODDER_1, 10],
  [ItemId.ITEM_BYPRODUCT_BEAN_1, ItemId.ITEM_RANCH_FODDER_2, 10],
] as const)("supply 30/min of the pool product from %s for %s", async (feed, product, feedRate) => {
  const plan = await calculateProductionPlan([{ itemId: product, rate: 30 }],
    items, recipes, facilities, { rawMaterials: new Set([feed, ItemId.ITEM_LIQUID_WATER]) });
  expect(plan.lpStatus).toBe("ok");
  expect(plan.nodes.get(feed)).toMatchObject({ productionRate: expect.closeTo(feedRate, 3) });
  expect(plan.nodes.get(ItemId.ITEM_LIQUID_WATER)).toMatchObject({ productionRate: expect.closeTo(30, 3) });
  expect(plan.nodes.get(product)).toMatchObject({ productionRate: expect.closeTo(30, 3) });
});

// A two-second seed collection cycle yields two seeds per crop.
test.each([
  [ItemId.ITEM_CORP_BEAN_1, ItemId.ITEM_CORP_BEAN_SEED_1],
  [ItemId.ITEM_CORP_CABBAGE_1, ItemId.ITEM_CORP_CABBAGE_SEED_1],
  [ItemId.ITEM_CORP_CANOLAFLOWER_1, ItemId.ITEM_CORP_CANOLAFLOWER_SEED_1],
  [ItemId.ITEM_CORP_MUSHROOM_1, ItemId.ITEM_CORP_MUSHROOM_SEED_1],
  [ItemId.ITEM_CORP_POTATO_1, ItemId.ITEM_CORP_POTATO_SEED_1],
  [ItemId.ITEM_CORP_STRAWBERRY_1, ItemId.ITEM_CORP_STRAWBERRY_SEED_1],
  [ItemId.ITEM_CORP_SUGARCANE_1, ItemId.ITEM_CORP_SUGARCANE_SEED_1],
  [ItemId.ITEM_CORP_TOMATO_1, ItemId.ITEM_CORP_TOMATO_SEED_1],
  [ItemId.ITEM_CORP_WHITEGOURD_1, ItemId.ITEM_CORP_WHITEGOURD_SEED_1],
])("one seed collector converts 30 %s into 60 %s per minute", async (crop, seed) => {
  const plan = await calculateProductionPlan([{ itemId: seed, rate: 60 }],
    items, recipes, facilities, { rawMaterials: new Set([crop]) });
  expect(plan.lpStatus).toBe("ok");
  expect(plan.nodes.get(crop)).toMatchObject({ productionRate: expect.closeTo(30, 3) });
  expect(plan.nodes.get(seed)).toMatchObject({ productionRate: expect.closeTo(60, 3) });
  expect(plan.bins.map(bin => [bin.facilityId, bin.buildingCount])).toEqual([[FacilityId.SEEDCOLLECTOR_1, 1]]);
});

// With empty containers and contents supplied, each filled unit needs
// one of each. One filling unit runs six drink or thirty gas cycles/min.
test.each([
  [ItemId.ITEM_IRON_BOTTLE, ItemId.ITEM_CORP_STRAWBERRY_1, ItemId.ITEM_INN_DRINK_10, 6],
  [ItemId.ITEM_IRON_BOTTLE, ItemId.ITEM_RANCH_MILK_1, ItemId.ITEM_INN_DRINK_2, 6],
  [ItemId.ITEM_IRON_BOTTLE, ItemId.ITEM_CORP_SUGARCANE_1, ItemId.ITEM_INN_DRINK_4, 6],
  [ItemId.ITEM_IRON_BOTTLE, ItemId.ITEM_RANCH_MILK_2, ItemId.ITEM_INN_DRINK_7, 6],
  [ItemId.ITEM_COPPER_JAR, ItemId.ITEM_GAS_COPPER_BRIGHT_CLEAR, ItemId.ITEM_GASJAR_COPPER_GAS_COPPER_BRIGHT_CLEAR, 30],
  [ItemId.ITEM_COPPER_JAR, ItemId.ITEM_GAS_COPPER_BRIGHT_TURBID, ItemId.ITEM_GASJAR_COPPER_GAS_COPPER_BRIGHT_TURBID, 30],
  [ItemId.ITEM_COPPER_JAR, ItemId.ITEM_GAS_COPPER_ENR_HENG, ItemId.ITEM_GASJAR_COPPER_GAS_COPPER_ENR_HENG, 30],
  [ItemId.ITEM_COPPER_JAR, ItemId.ITEM_GAS_XIRANITE_ENR_HENG, ItemId.ITEM_GASJAR_COPPER_GAS_XIRANITE_ENR_HENG, 30],
] as const)("fill %s with %s to produce %s", async (container, contents, product, rate) => {
  const plan = await calculateProductionPlan([{ itemId: product, rate }],
    items, recipes, facilities, { rawMaterials: new Set([container, contents]) });
  expect(plan.lpStatus).toBe("ok");
  for (const id of [container, contents, product]) {
    expect(plan.nodes.get(id)).toMatchObject({ productionRate: expect.closeTo(rate, 3) });
  }
  expect(plan.bins.map(bin => [bin.facilityId, bin.buildingCount])).toEqual([[FacilityId.FILLING_POWDER_MC_1, 1]]);
});

test("one L-Array supplies 6 L-Cuprium per minute with Cuprium recirculation", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate: 6 }],
    items,
    basicProjectorRecipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]) },
  );
  const target = plan.nodes.get(ItemId.ITEM_COPPER_MING);
  expect(target?.type).toBe("item");
  if (target?.type !== "item") throw new Error("Missing L-Cuprium target");
  expect(target.productionRate).toBeCloseTo(6, 3);
  const projectors = [...plan.nodes.values()].filter(
    (node) => node.type === "recipe" && node.facility.id === FacilityId.MAGIC_SPAWNER_1,
  );
  expect(projectors).toHaveLength(1);
  // The level-1 array converts 20% of one 30/min belt. Recirculating
  // the other 24/min leaves 6/min of fresh Cuprium to feed the belt.
  const cuprium = plan.nodes.get(ItemId.ITEM_COPPER_NUGGET);
  expect(cuprium?.type).toBe("item");
  if (cuprium?.type !== "item") throw new Error("Missing Cuprium supply");
  expect(cuprium.productionRate).toBeCloseTo(6, 3);
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  expect(gas?.type).toBe("item");
  if (gas?.type !== "item") throw new Error("Missing Xiragen supply");
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(6, 3);
});

test.each([3, 12])("a level-one L-Array draws 6 Xiragen per minute for %i L-Cuprium per minute", async (rate) => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate }],
    items,
    basicProjectorRecipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]) },
  );
  const target = plan.nodes.get(ItemId.ITEM_COPPER_MING);
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (target?.type !== "item" || gas?.type !== "item") {
    throw new Error("Missing L-Cuprium output or Xiragen supply");
  }
  expect(target.productionRate).toBeCloseTo(rate, 3);
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(6, 3);
  const projector = plan.nodes.get(RecipeId.FORMATION_MAGIC_MING_ITEM_COPPER_MING_1);
  if (projector?.type !== "recipe") throw new Error("Missing L-Array projector");
  expect(projector.facilityCount).toBeCloseTo(1, 3);
});

test("overlapping L and T arrays supply 35 Equprium per minute with two projectors", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 35 }],
    items,
    basicProjectorRecipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]) },
  );
  const output = plan.nodes.get(ItemId.ITEM_COPPER_ENR_HENG);
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (output?.type !== "item" || gas?.type !== "item") {
    throw new Error("Missing Equprium output or Xiragen supply");
  }
  expect(output.productionRate).toBeCloseTo(35, 3);
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(12, 3);
  const projectors = [...plan.nodes.values()].flatMap((node) =>
    node.type === "recipe" && node.facility.id === FacilityId.MAGIC_SPAWNER_1
      ? [node.facilityCount]
      : [],
  );
  expect(projectors).toEqual([2]);
  const bin = plan.bins.find((candidate) => candidate.facilityId === FacilityId.MAGIC_SPAWNER_1);
  expect(bin?.externalOutputs.find((flow) => flow.itemId === ItemId.ITEM_COPPER_ENR_HENG)?.rate)
    .toBeCloseTo(35, 3);
  expect(bin?.externalInputs.find((flow) => flow.itemId === ItemId.ITEM_GAS_XIRANITE)?.rate)
    .toBeCloseTo(12, 3);
});

test("four L projections reach 145 L-Cuprium per minute at the level-four conversion rate", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate: 145 }],
    items,
    basicProjectorRecipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]) },
  );
  const stack = [...plan.nodes.values()].find(
    (node) => node.type === "recipe" && node.recipe.facilitiesPerRun === 4,
  );
  const target = plan.nodes.get(ItemId.ITEM_COPPER_MING);
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (stack?.type !== "recipe" || target?.type !== "item" || gas?.type !== "item") {
    throw new Error("Missing level-four L-Array, output or supply");
  }
  // Lower levels add 30/min per projector. Level four converts all five
  // 30/min belts, so four projectors suffice where lower tiers need five.
  expect(stack.facilityCount).toBe(4);
  expect(target.productionRate).toBeCloseTo(145, 3);
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(24, 3);
});

test("one Bipolar Forge supplies 50 L-Cuprium per minute across two separate arrays", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate: 50 }],
    items,
    recipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]) },
  );
  const target = plan.nodes.get(ItemId.ITEM_COPPER_MING);
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (target?.type !== "item" || gas?.type !== "item") {
    throw new Error("Missing bipolar array output or Xiragen supply");
  }
  expect(target.productionRate).toBeCloseTo(50, 3);
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(6, 3);
  const projectors = [...plan.nodes.values()].flatMap((node) =>
    node.type === "recipe" && node.recipe.fixedInput
      ? [[node.facility.id, node.facilityCount]]
      : [],
  );
  expect(projectors).toEqual([[FacilityId.MAGIC_SPAWNER_2, 1]]);
});

test.each([
  { copper: 15, xiranite: 5, gas: 6 },
  { copper: 25, xiranite: 15, gas: 12 },
])("Cuprium and Xiranite share one L-Array's belt capacity at $copper + $xiranite per minute", async ({ copper, xiranite, gas }) => {
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: copper },
    { itemId: ItemId.ITEM_XIRANITE_MING, rate: xiranite },
  ];
  const plan = await calculateProductionPlan(targets, items, basicProjectorRecipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.productionRate).toBeCloseTo(rate, 3);
  }
  const fuel = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (fuel?.type !== "item") throw new Error("Missing Xiragen supply");
  expect(fuel.rawSupplyRate ?? fuel.productionRate).toBeCloseTo(gas, 3);
});

test("a single Bipolar Forge supplies unequal L- and T-Cuprium targets", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate: 12 }, { itemId: ItemId.ITEM_COPPER_HUI, rate: 6 }],
    items,
    recipes,
    facilities,
    {
      rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]),
      rawCaps: new Map([[ItemId.ITEM_COPPER_NUGGET, 18], [ItemId.ITEM_GAS_XIRANITE, 6]]),
    },
  );
  for (const [itemId, rate] of [
    [ItemId.ITEM_COPPER_MING, 12],
    [ItemId.ITEM_COPPER_HUI, 6],
    [ItemId.ITEM_COPPER_NUGGET, 18],
    [ItemId.ITEM_GAS_XIRANITE, 6],
  ] as const) {
    const node = plan.nodes.get(itemId);
    if (node?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(node.rawSupplyRate ?? node.productionRate, itemId).toBeCloseTo(rate, 3);
  }
  const projector = plan.bins.filter((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2);
  expect(projector.map((bin) => bin.buildingCount)).toEqual([1]);
  expect(projector[0].externalOutputs.find((flow) => flow.itemId === ItemId.ITEM_COPPER_MING)?.rate)
    .toBeCloseTo(12, 3);
  expect(projector[0].externalOutputs.find((flow) => flow.itemId === ItemId.ITEM_COPPER_HUI)?.rate)
    .toBeCloseTo(6, 3);
});

test("two opposed Bipolar Forges share the Xiragen supply of two Equilibrium arrays", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 50 }, { itemId: ItemId.ITEM_XIRANITE_ENR_HENG, rate: 35 }],
    items,
    recipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]) },
  );
  for (const [itemId, rate] of [
    [ItemId.ITEM_COPPER_ENR_HENG, 50],
    [ItemId.ITEM_XIRANITE_ENR_HENG, 35],
    [ItemId.ITEM_GAS_XIRANITE, 12],
  ] as const) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.rawSupplyRate ?? item.productionRate, itemId).toBeCloseTo(rate, 3);
  }
  const bipolars = plan.bins.filter((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2);
  expect(bipolars.map((bin) => bin.buildingCount)).toEqual([2]);
});

test.each([
  { first: ItemId.ITEM_COPPER_MING, second: ItemId.ITEM_XIRANITE_MING, copper: 40, xiranite: 5, forges: 1 },
  { first: ItemId.ITEM_COPPER_ENR_HENG, second: ItemId.ITEM_XIRANITE_ENR_HENG, copper: 75, xiranite: 40, forges: 2 },
  { first: ItemId.ITEM_COPPER_ENR_HENG, second: ItemId.ITEM_XIRANITE_ENR_HENG, copper: 80, xiranite: 45, forges: 4 },
])("two same-mode projection areas can split $copper and $xiranite units of throughput", async ({ first, second, copper, xiranite, forges }) => {
  const targets = [{ itemId: first, rate: copper }, { itemId: second, rate: xiranite }];
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.productionRate).toBeCloseTo(rate, 3);
  }
  const supply = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (supply?.type !== "item") throw new Error("Missing Xiragen");
  expect(supply.rawSupplyRate ?? supply.productionRate).toBeCloseTo(forges * 6, 3);
  const projectors = plan.bins.filter((bin) =>
    bin.facilityId === FacilityId.MAGIC_SPAWNER_2 || bin.facilityId === FacilityId.MAGIC_SPAWNER_1,
  );
  const totalProjectors = projectors.reduce((count, bin) => count + bin.buildingCount, 0);
  expect(totalProjectors).toBe(forges);
  if (forges < 4) expect(projectors.every((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)).toBe(true);
});

test("four Bipolar Forges share a level-four L-Array and two E-Arrays", async () => {
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: 145 },
    { itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 100 },
  ];
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]),
  });
  for (const { itemId, rate } of targets) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.productionRate).toBeCloseTo(rate, 3);
  }
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (gas?.type !== "item") throw new Error("Missing Xiragen supply");
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(24, 3);
  expect(plan.bins.filter((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .map((bin) => bin.buildingCount)).toEqual([4]);
});

test("four Bipolar Forges pool copper and Xiranite separately in the central and side arrays", async () => {
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: 125 },
    { itemId: ItemId.ITEM_XIRANITE_MING, rate: 20 },
    { itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 90 },
    { itemId: ItemId.ITEM_XIRANITE_ENR_HENG, rate: 20 },
  ];
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.productionRate).toBeCloseTo(rate, 3);
  }
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (gas?.type !== "item") throw new Error("Missing Xiragen supply");
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(24, 3);
  expect(plan.bins.filter((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .map((bin) => bin.buildingCount)).toEqual([4]);
});

test.each([
  { l: 145, t: 110, e: 0 },
  { l: 145, t: 50, e: 60 },
])("four Bipolar Forges can set their two side arrays independently ($l L, $t T, $e E)", async ({ l, t, e }) => {
  // All four origins point one slot into (0,0). Each remaining slot reaches
  // one of (-9,-9) and (9,9), giving two independently selectable pairs.
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: l },
    { itemId: ItemId.ITEM_COPPER_HUI, rate: t },
    { itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: e },
  ].filter(({ rate }) => rate > 0);
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]),
  });
  for (const { itemId, rate } of targets) {
    expect(plan.nodes.get(itemId)).toMatchObject({ productionRate: expect.closeTo(rate, 3) });
  }
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ rawSupplyRate: expect.closeTo(24, 3) });
  expect(plan.bins.filter(bin => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .map(bin => bin.buildingCount)).toEqual([4]);
});

test.each([
  { copper: 410, xiranite: 0, forges: 6 },
  { copper: 700, xiranite: 14, forges: 10 },
  { copper: 420, xiranite: 1, forges: 7 },
])("straight bipolar chains share level-four interiors at $copper copper and $xiranite Xiranite/min", async ({ copper, xiranite, forges }) => {
  // A pair covers successive squares (9k,9k), (9k+9,9k+9) from the
  // two other corners. The two endpoints are level two (60/min each).
  // Every interior is level four (150/min), regardless of chain length.
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: copper },
    { itemId: ItemId.ITEM_XIRANITE_MING, rate: xiranite },
  ].filter(({ rate }) => rate > 0);
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]),
    rawCaps: new Map([[ItemId.ITEM_GAS_XIRANITE, forges * 6]]),
    facilityCaps: new Map([[FacilityId.MAGIC_SPAWNER_2, forges]]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    expect(plan.nodes.get(itemId)).toMatchObject({ productionRate: expect.closeTo(rate, 3) });
  }
  expect(plan.nodes.get(ItemId.ITEM_COPPER_NUGGET)).toMatchObject({ productionRate: expect.closeTo(copper, 3) });
  if (xiranite) expect(plan.nodes.get(ItemId.ITEM_XIRANITE_POWDER)).toMatchObject({ productionRate: expect.closeTo(xiranite, 3) });
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ rawSupplyRate: expect.closeTo(forges * 6, 3) });
  expect(plan.bins.filter(bin => bin.facilityId === FacilityId.MAGIC_SPAWNER_1 || bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .reduce((sum, bin) => sum + bin.buildingCount, 0)).toBe(forges);
  expect(plan.warnings.filter(warning => warning.kind === "raw-over-cap" || warning.kind === "facility-over-cap")).toEqual([]);
});

test.each([false, true])("six Bipolar Forges produce 210 L- and 210 T-Cuprium with reversed targets %s", async (reverse) => {
  // The three opposed pairs cover four successive squares. Assign one
  // interior (150) and one endpoint (60) to each mode.
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: 210 },
    { itemId: ItemId.ITEM_COPPER_HUI, rate: 210 },
  ];
  if (reverse) targets.reverse();
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]),
    rawCaps: new Map([[ItemId.ITEM_GAS_XIRANITE, 36]]),
    facilityCaps: new Map([[FacilityId.MAGIC_SPAWNER_2, 6]]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    expect(plan.nodes.get(itemId)).toMatchObject({ productionRate: expect.closeTo(rate, 3) });
  }
  expect(plan.nodes.get(ItemId.ITEM_COPPER_NUGGET)).toMatchObject({ productionRate: expect.closeTo(420, 3) });
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ productionRate: expect.closeTo(36, 3) });
  expect(plan.bins.filter(bin => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .reduce((sum, bin) => sum + bin.buildingCount, 0)).toBe(6);
  expect(plan.warnings.filter(warning => warning.kind === "raw-over-cap" || warning.kind === "facility-over-cap")).toEqual([]);
});

test("an extended chain independently assigns L, T and Equilibrium interiors and shares their feeds", async () => {
  // Five links, four interiors (L, T, E, E) and endpoints (L, T).
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: 170 },
    { itemId: ItemId.ITEM_XIRANITE_MING, rate: 40 },
    { itemId: ItemId.ITEM_COPPER_HUI, rate: 140 },
    { itemId: ItemId.ITEM_XIRANITE_HUI, rate: 70 },
    { itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 150 },
    { itemId: ItemId.ITEM_XIRANITE_ENR_HENG, rate: 90 },
  ];
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    expect(plan.nodes.get(itemId)).toMatchObject({ productionRate: expect.closeTo(rate, 3) });
  }
  expect(plan.nodes.get(ItemId.ITEM_COPPER_NUGGET)).toMatchObject({ productionRate: expect.closeTo(460, 3) });
  expect(plan.nodes.get(ItemId.ITEM_XIRANITE_POWDER)).toMatchObject({ productionRate: expect.closeTo(200, 3) });
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ productionRate: expect.closeTo(60, 3) });
  expect(plan.bins.filter(bin => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .reduce((sum, bin) => sum + bin.buildingCount, 0)).toBe(10);
});

test("a fully loaded six-forge chain cannot subdivide an array between L and T", async () => {
  // At exactly 420/min all two interiors and two endpoints must run full.
  // Each 150 or 60/min square has one mode, so neither 215 nor 205 can
  // be formed by assigning these four whole squares.
  const pinned = RecipeId.FORMATION_MAGIC_SPAWNER_2_STRAIGHT_CHAIN_MIXED;
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: 215 },
    { itemId: ItemId.ITEM_COPPER_HUI, rate: 205 },
  ];
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]),
    recipeOverrides: new Map(targets.map(({ itemId }) => [itemId, pinned])),
  });
  expect(plan.nodes.get(pinned)).toMatchObject({ type: "recipe", facilityCount: 8 });
  expect(plan.nodes.get(ItemId.ITEM_GAS_XIRANITE)).toMatchObject({ productionRate: expect.closeTo(48, 3) });
});

test("an explicitly pinned homogeneous chain survives mixed-chain pruning", async () => {
  const pinned = RecipeId.FORMATION_MAGIC_SPAWNER_2_STRAIGHT_CHAIN_MAGIC_MING;
  const targets = [
    { itemId: ItemId.ITEM_COPPER_MING, rate: 250 },
    { itemId: ItemId.ITEM_COPPER_HUI, rate: 1 },
  ];
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]),
    recipeOverrides: new Map([[ItemId.ITEM_COPPER_MING, pinned]]),
  });
  expect(plan.nodes.get(pinned)).toMatchObject({ type: "recipe", facilityCount: 4 });
  expect(plan.bins.filter(bin => bin.recipeIds.includes(pinned))
    .flatMap(bin => bin.externalOutputs.filter(flow => flow.itemId === ItemId.ITEM_COPPER_MING))
    .reduce((sum, flow) => sum + flow.rate, 0)).toBeCloseTo(250, 3);
});

test("four Bipolar Forges can supply 250 L-Cuprium with all three arrays set to L", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_MING, rate: 250 }],
    items, recipes, facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_GAS_XIRANITE]) },
  );
  const target = plan.nodes.get(ItemId.ITEM_COPPER_MING);
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (target?.type !== "item" || gas?.type !== "item") {
    throw new Error("Missing L-Cuprium output or Xiragen");
  }
  // A forge has at most two projection slots; even the most efficient
  // tier yields only 150/4 per slot, so three forges cannot exceed 225.
  // Four forges supply 150 in the center plus 60 in each side array.
  expect(target.productionRate).toBeCloseTo(250, 3);
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(24, 3);
  expect(plan.bins.filter((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .map((bin) => bin.buildingCount)).toEqual([4]);
});

test.each([
  [{ itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 60 },
    { itemId: ItemId.ITEM_COPPER_MING, rate: 30 },
    { itemId: ItemId.ITEM_COPPER_HUI, rate: 30 }],
  [{ itemId: ItemId.ITEM_COPPER_ENR_HENG, rate: 48 },
    { itemId: ItemId.ITEM_XIRANITE_ENR_HENG, rate: 6 },
    { itemId: ItemId.ITEM_COPPER_MING, rate: 48 },
    { itemId: ItemId.ITEM_XIRANITE_MING, rate: 6 }],
].map((targets) => ({ targets })))("two Bipolar Forges suffice for $targets.length overlapping array outputs", async ({ targets }) => {
  const plan = await calculateProductionPlan(targets, items, recipes, facilities, {
    rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]),
  });
  expect(plan.lpStatus).toBe("ok");
  for (const { itemId, rate } of targets) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.productionRate).toBeCloseTo(rate, 3);
  }
  const gas = plan.nodes.get(ItemId.ITEM_GAS_XIRANITE);
  if (gas?.type !== "item") throw new Error("Missing Xiragen supply");
  // Equilibrium alone requires two layers on the same square, and each
  // bipolar's two offsets are distinct. One forge cannot supply these targets.
  expect(gas.rawSupplyRate ?? gas.productionRate).toBeCloseTo(12, 3);
  expect(plan.bins.filter((bin) => bin.facilityId === FacilityId.MAGIC_SPAWNER_2)
    .map((bin) => bin.buildingCount)).toEqual([2]);
});

test("one fully loaded Lucidolite reaction averages 30 clean and 30 turbid gas per minute", async () => {
  const clean = ItemId.ITEM_GAS_COPPER_BRIGHT_CLEAR;
  const turbid = ItemId.ITEM_GAS_COPPER_BRIGHT_TURBID;
  const plan = await calculateProductionPlan(
    [{ itemId: clean, rate: 30 }, { itemId: turbid, rate: 30 }],
    items,
    recipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_GAS_COPPER_ENR_HENG, ItemId.ITEM_GAS_XIRANITE_ENR_HENG]) },
  );
  const reactor = plan.nodes.get(RecipeId.GAS_REACTOR_GAS_COPPER_BRIGHT_CLEAR_1);
  if (reactor?.type !== "recipe") throw new Error("Missing Lucidolite reaction");
  expect(reactor.facilityCount).toBeCloseTo(1, 3);
  for (const itemId of [clean, turbid]) {
    const gas = plan.nodes.get(itemId);
    if (gas?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(gas.productionRate).toBeCloseTo(30, 3);
  }
});

test("one HC Wuling Battery per minute uses five Equiranite and twenty dense powder", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_PROC_BATTERY_6, rate: 1 }],
    items,
    recipes,
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE, ItemId.ITEM_ORIGINIUM_ENR_POWDER]) },
  );
  for (const [itemId, rate] of [
    [ItemId.ITEM_PROC_BATTERY_6, 1],
    [ItemId.ITEM_XIRANITE_ENR_HENG, 5],
    [ItemId.ITEM_XIRANITE_POWDER, 5],
    [ItemId.ITEM_ORIGINIUM_ENR_POWDER, 20],
    [ItemId.ITEM_GAS_XIRANITE, 12],
  ] as const) {
    const node = plan.nodes.get(itemId);
    if (node?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(node.rawSupplyRate ?? node.productionRate).toBeCloseTo(rate, 3);
  }
});

test("one Bipolar Forge supplies both inputs for six CuPKG Luminarite Components per minute", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_XIRANITE_MING, rate: 6 }],
    items, recipes, facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]) },
  );
  expect(plan.lpStatus).toBe("ok");
  for (const [itemId, rate] of [
    [ItemId.ITEM_COPPER_XIRANITE_MING, 6],
    [ItemId.ITEM_COPPER_MING_CMPT, 12],
    [ItemId.ITEM_COPPER_NUGGET, 12],
    [ItemId.ITEM_XIRANITE_POWDER, 6],
    [ItemId.ITEM_GAS_XIRANITE, 6],
  ] as const) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.rawSupplyRate ?? item.productionRate, itemId).toBeCloseTo(rate, 3);
  }
});

test("one Bipolar Forge supplies all three array products for five CuPKG Heavy IC per minute", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_XIRANITE_HUI, rate: 5 }],
    items, recipes, facilities,
    { rawMaterials: new Set([ItemId.ITEM_COPPER_NUGGET, ItemId.ITEM_XIRANITE_POWDER, ItemId.ITEM_GAS_XIRANITE]) },
  );
  expect(plan.lpStatus).toBe("ok");
  for (const [itemId, rate] of [
    [ItemId.ITEM_COPPER_XIRANITE_HUI, 5],
    [ItemId.ITEM_COPPER_HUI_CMPT, 15],
    [ItemId.ITEM_XIRANITE_MING, 5],
    [ItemId.ITEM_XIRANITE_HUI, 5],
    [ItemId.ITEM_XIRANITE_ENR_POWDER, 2],
    [ItemId.ITEM_COPPER_NUGGET, 15],
    [ItemId.ITEM_XIRANITE_POWDER, 10],
    [ItemId.ITEM_GAS_XIRANITE, 6],
  ] as const) {
    const item = plan.nodes.get(itemId);
    if (item?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(item.rawSupplyRate ?? item.productionRate, itemId).toBeCloseTo(rate, 3);
  }
});

test("turbid gas goes to Waste Treatment when purification is unavailable", async () => {
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_GAS_COPPER_BRIGHT_CLEAR, rate: 15 }],
    items,
    recipes.filter((recipe) => recipe.id !== RecipeId.LIQUID_PURIFIER_GAS_COPPER_BRIGHT_CLEAR_1),
    facilities,
    { rawMaterials: new Set([ItemId.ITEM_GAS_COPPER_ENR_HENG, ItemId.ITEM_GAS_XIRANITE_ENR_HENG]) },
  );
  expect(plan.lpStatus).toBe("ok");
  const treatment = plan.nodes.get(RecipeId.FLUID_CONSUME_LIQUID_CLEANER_1_ITEM_GAS_COPPER_BRIGHT_TURBID);
  if (treatment?.type !== "recipe") throw new Error("Missing turbid gas disposal");
  expect(treatment.facilityCount).toBeCloseTo(0.5, 3);
});

test("30 Lucidolite Energy Bricks per minute recover the turbid half of the gas reaction", async () => {
  // With the feeds below, let g be reaction cycles/min, p turbid gas
  // purified/min, and b Lucidolite made directly in the balancer/min.
  // The gas split implies p <= g. Ignoring the fixed forge fuel and
  // brick powder, the weighted feed cost is 4.5g + 1.1p + 4b, at
  // least 2.8(g + p + b). Equality at 30 bricks uses g = p = 15 and b = 0.
  const plan = await calculateProductionPlan(
    [{ itemId: ItemId.ITEM_COPPER_BRIGHT_CUBE, rate: 30 }],
    items,
    recipes,
    facilities,
    { rawMaterials: new Set([
      ItemId.ITEM_COPPER_NUGGET,
      ItemId.ITEM_XIRANITE_POWDER,
      ItemId.ITEM_FILTER_CORE,
      ItemId.ITEM_GAS_XIRANITE,
      ItemId.ITEM_ORIGINIUM_ENR_POWDER,
    ]) },
  );
  expect(plan.lpStatus).toBe("ok");
  expect(plan.nodes.has(RecipeId.MAGIC_BALANCER_1_COPPER_BRIGHT_1)).toBe(false);
  const purifier = plan.nodes.get(RecipeId.LIQUID_PURIFIER_GAS_COPPER_BRIGHT_CLEAR_1);
  if (purifier?.type !== "recipe") throw new Error("Missing turbid gas purification");
  expect(purifier.facilityCount).toBeCloseTo(0.25, 3);
  for (const [itemId, rate] of [
    [ItemId.ITEM_COPPER_BRIGHT_CUBE, 30],
    [ItemId.ITEM_COPPER_BRIGHT_CMPT, 30],
    [ItemId.ITEM_COPPER_BRIGHT, 30],
    [ItemId.ITEM_GAS_COPPER_BRIGHT_CLEAR, 30],
    [ItemId.ITEM_GAS_COPPER_ENR_HENG, 15],
    [ItemId.ITEM_GAS_XIRANITE_ENR_HENG, 15],
    [ItemId.ITEM_GAS_COPPER_BRIGHT_TURBID, 15],
    [ItemId.ITEM_FILTER_CORE, 15],
    [ItemId.ITEM_COPPER_ENR_HENG, 30],
    [ItemId.ITEM_XIRANITE_ENR_HENG, 30],
    [ItemId.ITEM_COPPER_NUGGET, 30],
    [ItemId.ITEM_XIRANITE_POWDER, 30],
    [ItemId.ITEM_ORIGINIUM_ENR_POWDER, 30],
    [ItemId.ITEM_GAS_XIRANITE, 21],
  ] as const) {
    const node = plan.nodes.get(itemId);
    if (node?.type !== "item") throw new Error(`Missing ${itemId}`);
    expect(node.rawSupplyRate ?? node.productionRate, itemId).toBeCloseTo(rate, 3);
  }
});
