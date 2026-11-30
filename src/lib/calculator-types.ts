import type {
  DomainId,
  ItemId,
  RecipeId,
  FacilityId,
  Item,
  Recipe,
  Facility,
} from "@/types";

export type ProductionMaps = {
  itemMap: Map<ItemId, Item>;
  recipeMap: Map<RecipeId, Recipe>;
  facilityMap: Map<FacilityId, Facility>;
};

export type ItemNode = {
  itemId: ItemId;
  item: Item;
  isRawMaterial: boolean;
};

export type RecipeNodeData = {
  recipeId: RecipeId;
  recipe: Recipe;
  facility: Facility;
};

export type BipartiteGraph = {
  itemNodes: Map<ItemId, ItemNode>;
  recipeNodes: Map<RecipeId, RecipeNodeData>;

  itemConsumedBy: Map<ItemId, Set<RecipeId>>;

  recipeInputs: Map<RecipeId, Set<ItemId>>;
  recipeOutputs: Map<RecipeId, Set<ItemId>>;

  targets: Set<ItemId>;
  rawMaterials: Set<ItemId>;
  /**
   * Raws that ALSO have an active producer recipe under the current
   * plan (subset of `@/data`'s `producibleRaws` policy set, restricted
   * to those with ≥1 surviving producer). Disjoint from `rawMaterials`:
   * these are NOT infinite leaves — the LP gives them a balance row plus
   * a capped vent/mine-supply variable so it can choose vent-mine vs.
   * craft. Their item nodes keep `isRawMaterial: true` (still vent-
   * sourced for pickups/power). See `.claude/rules/solver.md`.
   */
  producibleRaws: Set<ItemId>;
};

export type SCCInfo = {
  id: string;
  items: Set<ItemId>;
  recipes: Set<RecipeId>;
  externalInputs: Set<ItemId>;
};

/**
 * One active Metastorage import in a solved flow: the route's single
 * transferred item with its LP-chosen rate and TTV accounting. Empty
 * `FlowData.metastorageFlows` means no route was supplied or the LP
 * left every route unused.
 */
export type MetastorageFlow = {
  sourceDomain: DomainId;
  itemId: ItemId;
  ratePerMinute: number;
  ttvCostPerItem: number;
  ttvUsedPerMinute: number;
  ttvBudgetPerMinute: number;
  /** TTV/min beyond the budget absorbed by the soft-cap slack (0 = within budget). */
  ttvOverusePerMinute: number;
};

/** Per-building material rates after solving a projector's actual load. */
export type EffectiveRecipe = Recipe & { proportionalSetLoad?: number };

export type FlowData = {
  itemDemands: Map<ItemId, number>;
  recipeFacilityCounts: Map<RecipeId, number>;
  effectiveRecipes?: ReadonlyMap<RecipeId, EffectiveRecipe>;
  metastorageFlows: MetastorageFlow[];
  /**
   * Per-item vent/mine draw (items/min) for `producibleRaws` — the value
   * of the LP's `rawsupply_*` variable. This is the RAW-sourced portion
   * only (the recipe-produced portion lives in the producer recipes'
   * facility counts). The calculator uses it to set the item node's
   * `rawSupplyRate` so pickup-pump sizing + `raw-over-cap` judge the vent
   * draw, not total production. Empty for plans with no producible raws.
   */
  rawSupplyRates: Map<ItemId, number>;
};

/**
 * LP-solution quality metrics surfaced by `calculateFlows` for the
 * Metastorage candidate enumeration in `calculator.ts`. Compared
 * lexicographically: `feasible` → `slackMagnitude` →
 * `facilityPlacementOveruse` → `powerShortfall` → `totalRawCost` →
 * `totalBuildingCount` → `totalPower` → `totalTtvUsedPerMinute`.
 * `ttvOverusePerMinute` is not a ranking key
 * — it's the viability gate: any positive value disqualifies the
 * candidate outright (an over-budget plan is physically unrealizable).
 *
 * **Cross-unit rule**: metrics with different units must NEVER be
 * summed into one key — `powerShortfall` (watts) folded into
 * `slackMagnitude` (items/min) once let the selection trade a cap
 * violation for a token amount of generation. New soft tiers get
 * their own comparison key at the position matching the LP's penalty
 * lattice.
 */
export type FlowSolveMetrics = {
  feasible: boolean;
  /**
   * Pass-1 failure reason when `feasible` is false (threaded from
   * `solveLP` so the plan can carry an honest `lpStatus` instead of a
   * silent empty shell — see `PlanLpStatus` in `types/production.ts`).
   * Absent on feasible solves.
   */
  failureReason?: "infeasible" | "unbounded" | "solver_error";
  /**
   * Σ of the `SLACK_PENALTY`-tier soft-constraint violations (disposal
   * deficits + surpluses + raw-cap overuse + TTV-budget overuse), all
   * in items-per-minute-scale units. A candidate with less slack is
   * strictly better regardless of cost totals — the LP itself already
   * prices this tier at `SLACK_PENALTY`, this mirrors that ranking
   * across separate solves. `powerShortfall` (watts — a LOWER tier and
   * a different unit) is deliberately NOT included; it has its own
   * comparison key.
   */
  slackMagnitude: number;
  /**
   * Σ over capped **single-formula** facilities of `max(0, Σ ceil(fc_r) −
   * cap)` — the number of PHYSICAL buildings the candidate would place
   * over a facility cap through fragmentation (a fractional total that
   * fits the cap but whose per-recipe ceilings exceed it). The LP's own
   * facility-cap slack only sees the FRACTIONAL total, so a candidate
   * that runs a 0.42-building sliver of an extra recipe on a capped
   * single-formula facility looks free to it — but that sliver ceils to
   * a whole extra building. Ranked right after `slackMagnitude` (a
   * facility over-cap is an UNBUILDABLE hard limit) so the Metastorage
   * selection never picks an import that tips a facility over its cap
   * when a fitting choice (including no-import) exists. Its own
   * comparison key (buildings, not items/min — cross-unit rule). Always
   * 0 when no facility caps are set. See `.claude/rules/solver.md`.
   */
  facilityPlacementOveruse: number;
  /**
   * Σ TTV-budget overage across routes, in TTV/min. Positive ⟺ the LP
   * needed an import beyond a route's budget (only possible for
   * import-only demand — see `TTV_SLACK_PENALTY` in `lp-solver.ts`).
   */
  ttvOverusePerMinute: number;
  /**
   * Watts of self-sustaining-power demand not fundable from headroom
   * under the user's raw/facility caps (`LPSolution.powerShortfall`).
   * 0 when power sustain is off or fully funded. Surfaced by the
   * calculator as the `power-sustain-insufficient` plan warning, and
   * ranked as its own comparison key AFTER `slackMagnitude` (cap
   * compliance strictly dominates power coverage) and BEFORE
   * `totalRawCost` (covering power is worth real cost, within caps).
   */
  powerShortfall: number;
  totalRawCost: number;
  totalBuildingCount: number;
  totalPower: number;
  totalTtvUsedPerMinute: number;
};

export type InvalidSCCInfo = {
  sccId: string;
  involvedItems: Set<ItemId>;
  reason: "no_solution" | "no_external_demand";
};
