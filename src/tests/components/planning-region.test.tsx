// @vitest-environment happy-dom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { toast } from "sonner";
import { useDomainSettings } from "@/hooks/useDomainSettings";
import { usePlanningRegion } from "@/hooks/usePlanningRegion";
import { useProductionPlan } from "@/hooks/useProductionPlan";
import { DomainId, FacilityId, ItemId, RecipeId, RegionStructureId } from "@/types/constants";
import { calculate, searchMaximize, searchFit } from "@/lib/calc-client";

vi.mock("@/lib/calc-client", () => ({
  initCalcEngine: async () => {}, isCalcEngineReady: () => true,
  calculate: vi.fn(() => new Promise(() => {})), isCalcSuperseded: () => false,
  searchFit: vi.fn(),
  searchMaximize: vi.fn(() => ({ cancel() {}, promise: Promise.resolve({kind: "unbounded"}) })),
}));
vi.mock("@/lib/i18n-helpers", () => ({ getItemName: (item: {id: string}) => item.id }));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

function usePlanner() {
  const settings = useDomainSettings();
  const region = usePlanningRegion(settings);
  return { settings, region, draft: useProductionPlan(region) };
}

let planner: ReturnType<typeof usePlanner>;
let root: ReturnType<typeof createRoot>;
function Harness({ onReady }: { onReady: (value: ReturnType<typeof usePlanner>) => void }) {
  const value = usePlanner();
  useLayoutEffect(() => onReady(value));
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  history.replaceState(null, "", "/");
  root = createRoot(document.createElement("div"));
  await act(() => root.render(<Harness onReady={value => { planner = value; }} />));
  await act(() => planner.settings.applyOnboardingChoices(new Map(), DomainId.DOMAIN_2));
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("switching regions prunes the first target and maximizes the remaining target at its new index", async () => {
  const regional = ItemId.ITEM_COPPER_MING;
  const common = ItemId.ITEM_IRON_NUGGET;
  await act(() => planner.draft.setTargets([{ itemId: regional, rate: 6 }, { itemId: common, rate: 5 }]));
  const localRecipe = planner.region.availableRecipes.find(recipe => recipe.outputs.some(o => o.itemId === regional))!;
  await act(() => {
    planner.draft.setRecipeOverrides(new Map([[regional, localRecipe.id]]));
    planner.draft.handleToggleRawMaterial(regional);
    planner.draft.handleToggleRawMaterial(ItemId.ITEM_IRON_ORE);
  });
  expect(planner.draft.targets).toHaveLength(2);
  await act(() => planner.settings.setCurrentDomain(DomainId.DOMAIN_1));
  expect(planner.region.metastorageOnlyItemIds.has(regional)).toBe(true);
  expect(planner.draft.targets).toHaveLength(2);
  expect(vi.mocked(calculate).mock.lastCall?.[0].options.manualRawMaterials?.has(regional)).toBe(true);
  await act(() => planner.settings.metastorage.setRouteMode(DomainId.DOMAIN_2, "disabled"));
  expect(planner.draft.targets).toEqual([{ itemId: common, rate: 5 }]);
  expect(vi.mocked(calculate).mock.lastCall?.[0].options.manualRawMaterials).toEqual(new Set([ItemId.ITEM_IRON_ORE]));
  expect(planner.draft.recipeOverrides.size).toBe(0);
  await act(() => planner.draft.handleMaximizeTarget(0));
  expect(searchMaximize).toHaveBeenLastCalledWith(expect.objectContaining({
    targets: [{ itemId: common, rate: 5 }], index: 0, recipes: planner.region.availableRecipes,
  }));
  expect(vi.mocked(calculate).mock.lastCall?.[0].recipes).toBe(planner.region.availableRecipes);
});

test("a malformed import preserves both the draft and its completed Max mark", async () => {
  const target = { itemId: ItemId.ITEM_IRON_NUGGET, rate: 5 };
  await act(() => planner.draft.setTargets([target]));
  await act(() => planner.draft.handleMaximizeTarget(0));
  expect(planner.draft.maxedIndices.has(0)).toBe(true);
  const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
  const error = vi.spyOn(toast, "error");
  await act(() => planner.draft.handleOpenPlan());
  const file = new File([JSON.stringify({ version: "1", targets: [], manualRawMaterials: [], ceilMode: true })], "plan.json");
  const input = click.mock.contexts[0];
  if (!(input instanceof HTMLInputElement)) throw new Error("Expected file picker");
  Object.defineProperty(input, "files", { value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("invalidPlanFile"));
  });
  expect(planner.draft.targets).toEqual([target]);
  expect(planner.draft.ceilMode).toBe(false);
  expect(planner.draft.maxedIndices.has(0)).toBe(true);
});


test("loading an over-limit file clears Max and keeps its requested rate with auto-fit enabled", async () => {
  const itemId = ItemId.ITEM_IRON_NUGGET;
  const { calculateProductionPlan } = await import("@/lib/calculator");
  const { items, recipes, facilities } = await import("@/data");
  const overLimit = await calculateProductionPlan([{ itemId, rate: 20 }], items,
    recipes.filter(r => r.outputs.some(o => o.itemId === itemId) && r.inputs.every(i => i.itemId === ItemId.ITEM_IRON_ORE)), facilities, {
      rawMaterials: new Set([ItemId.ITEM_IRON_ORE]), rawCaps: new Map([[ItemId.ITEM_IRON_ORE, 1]]),
    });
  expect(overLimit.warnings.some(w => w.kind === "raw-over-cap")).toBe(true);
  await act(() => planner.draft.setTargets([{ itemId, rate: 2 }]));
  await act(() => planner.draft.handleMaximizeTarget(0));
  await act(() => planner.draft.setAutoFit(true));
  const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
  await act(() => planner.draft.handleOpenPlan());
  const input = click.mock.contexts[0];
  if (!(input instanceof HTMLInputElement)) throw new Error("Expected file picker");
  const targets = [{ itemId, rate: 20 }];
  const file = new File([JSON.stringify({version: "1", targets, recipeOverrides: {}, manualRawMaterials: [], ceilMode: true})], "plan.json");
  Object.defineProperty(input, "files", {value: [file]});
  vi.mocked(calculate).mockResolvedValueOnce(overLimit);
  await act(async () => { await input.onchange?.(new Event("change")); });
  expect(planner.draft.capIssueCount).toBeGreaterThan(0);
  expect(planner.draft.maxedIndices.size).toBe(0);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)); });
  expect(searchFit).not.toHaveBeenCalled();
  expect(planner.draft.targets).toEqual(targets);
});

test("changing Wuling inlet capacity updates the picker and the active solve together", async () => {
  const domain = DomainId.DOMAIN_2;
  const gate = FacilityId.LIQUID_CLEAN_GATE_1;
  await act(() => planner.draft.setTargets([{ itemId: ItemId.ITEM_IRON_NUGGET, rate: 5 }]));

  function verify(cap: number, byproduct: boolean) {
    const request = vi.mocked(calculate).mock.lastCall?.[0];
    expect(request?.recipes).toBe(planner.region.availableRecipes);
    expect(planner.region.availableRecipeIds.has(RecipeId.LIQUID_CLEAN_GATE_1_BYPRODUCT)).toBe(byproduct);
    expect(request?.options.facilityCaps?.get(gate)).toBe(cap);
    expect(request?.options.rawCaps?.get(ItemId.ITEM_IRON_ORE)).toBe(17);
  }

  await act(() => planner.settings.rawLimits.setRawLimitOverride(ItemId.ITEM_IRON_ORE, domain, 17));
  verify(3, true);
  await act(() => planner.settings.structures.toggle(domain, RegionStructureId.LIQUID_CLEAN_GATE_3));
  verify(2, false);
  await act(() => planner.settings.structures.toggle(domain, RegionStructureId.LIQUID_RECYCLE_GATE_1));
  verify(3, true);
});

test("import badges distinguish imported items and locally processed imports from independent production", async () => {
  await act(() => planner.settings.setCurrentDomain(DomainId.DOMAIN_1));
  const { importableItems, metastorageOnlyItemIds } = planner.region;
  expect(importableItems.has(ItemId.ITEM_COPPER_BOTTLE)).toBe(true);
  expect(metastorageOnlyItemIds.has(ItemId.ITEM_COPPER_BOTTLE)).toBe(true);
  expect(importableItems.has(ItemId.ITEM_ACTIVITY_XIRANITE_CMPT)).toBe(false);
  expect(metastorageOnlyItemIds.has(ItemId.ITEM_ACTIVITY_XIRANITE_CMPT)).toBe(true);
  expect(metastorageOnlyItemIds.has(ItemId.ITEM_IRON_NUGGET)).toBe(false);
});

test("an available planter cycle still needs startup inventory in the solved plan", async () => {
  const { calculateProductionPlan } = await import("@/lib/calculator");
  const target = ItemId.ITEM_PLANT_MOSS_1;
  await act(() => planner.settings.metastorage.setRouteMode(DomainId.DOMAIN_1, "disabled"));
  expect(planner.region.reachableItems.has(target)).toBe(true);
  await act(() => planner.draft.setTargets([{ itemId: target, rate: 6 }]));
  const request = vi.mocked(calculate).mock.lastCall?.[0];
  if (!request) throw new Error("Expected an active production plan");
  const plan = await calculateProductionPlan(request.targets, request.items, request.recipes, request.facilities, request.options);
  expect(plan.bins.some(bin => bin.prefillCandidates.includes(ItemId.ITEM_PLANT_MOSS_SEED_1))).toBe(true);
});
