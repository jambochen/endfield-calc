import type { Recipe, RecipeItem, ItemId } from "@/types";
import { projectorFlows, type Projector } from "../types/projector";

export function selectProjectorLanes(recipe: Recipe, accepts: (output: RecipeItem) => boolean): Recipe {
  const projector = recipe.projector;
  if (projector?.mode !== "independent") return recipe;
  const lanes = projector.lanes.filter(lane => accepts(lane.product));
  return lanes.length === projector.lanes.length
    ? recipe : { ...recipe, ...projectorFlows({ ...projector, lanes }) };
}

/** Each activity has one load, charged against the capacity of its group. */
export function projectorActivities(projector: Projector<ItemId>) {
  if (projector.mode === "proportional") {
    return [{ group: 0, inputs: projector.feeds, outputs: projector.products }];
  }
  return projector.lanes.map(({ group, feed, product }) => ({
    group, inputs: [feed], outputs: [product],
  }));
}

export function solvedProjectorFlows(
  projector: Projector<ItemId>,
  facilities: number,
  facilitiesPerRun: number,
  load: (lane: number) => number,
) {
  const inputs = new Map<ItemId, number>();
  const outputs = new Map<ItemId, number>();
  function add(totals: typeof inputs, item: RecipeItem, scale: number) {
    totals.set(item.itemId, (totals.get(item.itemId) ?? 0) + item.amount * scale);
  }
  for (const [index, activity] of projectorActivities(projector).entries()) {
    const scale = load(index) / facilities;
    for (const feed of activity.inputs) add(inputs, feed, scale);
    for (const product of activity.outputs) add(outputs, product, scale);
  }
  add(inputs, projector.fuel, 1 / facilitiesPerRun);
  const positive = (totals: typeof inputs) => [...totals].filter(([, amount]) => amount > 0)
    .map(([itemId, amount]) => ({ itemId, amount }));
  return { inputs: positive(inputs), outputs: positive(outputs) };
}
