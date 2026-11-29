import type { PowerFuel, Recipe, ItemId, RecipeId } from "@/types";
import { forcedDisposalItems } from "@/data";
import type {
  ProductionMaps,
  BipartiteGraph,
  SCCInfo,
} from "./calculator-types";

/**
 * Dismantle recipes recover raw resources from bottled byproducts.
 * Their inputs all start with `item_fbottle_*`. Detected via the input
 * prefix because the dismantle facility itself (`DISMANTLER_1`) can in
 * principle host other recipes; the prefix is a more stable signal.
 */
const isDismantleRecipe = (r: Recipe): boolean =>
  r.inputs.some((i) => i.itemId.startsWith("item_fbottle_"));

/**
 * Resolve the producer-recipe set for a single item under the current
 * plan's constraints.
 *
 * Order of operations matters:
 *
 *   1. **Filter to recipes that actually output `itemId`** — every recipe
 *      in `recipes` whose `outputs` includes the item.
 *   2. **Honour user pin (recipeOverrides)** — if the user has explicitly
 *      pinned a recipe for this item via the dropdown / URL `r=` flag,
 *      narrow the set to just that one recipe and return. The override
 *      is final; dismantler fallback and AIC-level exclusion don't apply
 *      *to the pin itself* because the user has overridden them.
 *   3. **Apply AIC / per-plan exclusions (recipeConstraints)** — drop any
 *      recipe the active research / domain settings have forbidden.
 *   4. **Per-item dismantler fallback** — if at least one *non-dismantle*
 *      producer survives, drop dismantle producers (they're rare-case
 *      bottled-resource recovery, not the canonical production path).
 *      If only dismantle producers remain, keep them so the item is
 *      still producible somehow.
 *
 * Returns an empty array iff no recipe can satisfy the item; callers
 * then mark the item as raw (chain-terminator) or surface infeasibility.
 */
function availableProducersFor(
  itemId: ItemId,
  recipes: Iterable<Recipe>,
  recipeOverrides: Map<ItemId, RecipeId> | undefined,
  recipeConstraints: Map<ItemId, Set<RecipeId>> | undefined,
): Recipe[] {
  const allProducers: Recipe[] = [];
  for (const r of recipes) {
    if (r.outputs.some((o) => o.itemId === itemId)) {
      allProducers.push(r);
    }
  }

  // User pin wins outright. If the pinned recipe still exists in the
  // available set, we narrow to just it; if it's been removed by AIC
  // research locks upstream, fall through to the standard pipeline and
  // let the LP / cleanup layers surface the discrepancy.
  if (recipeOverrides?.has(itemId)) {
    const pinnedId = recipeOverrides.get(itemId)!;
    const pinned = allProducers.find((r) => r.id === pinnedId);
    if (pinned) return [pinned];
    // Pinned recipe gone (AIC lock?); fall through to normal selection.
  }

  // Per-plan exclusions (AIC research, etc.).
  let pool = allProducers;
  const excluded = recipeConstraints?.get(itemId);
  if (excluded && excluded.size > 0) {
    pool = pool.filter((r) => !excluded.has(r.id));
  }

  // Per-item dismantler fallback: dismantlers only fire when they're
  // the sole producer.
  const nonDismantle = pool.filter((r) => !isDismantleRecipe(r));
  return nonDismantle.length > 0 ? nonDismantle : pool;
}

const getOrThrow = <K, V>(map: Map<K, V>, key: K, type: string): V => {
  const value = map.get(key);
  if (!value) throw new Error(`${type} not found: ${key}`);
  return value;
};

/**
 * Build a bipartite item↔recipe graph rooted at the user's targets.
 *
 * **Multi-recipe traversal**: every reachable item gets edges to **all**
 * of its surviving producers (per `availableProducersFor`), not just one
 * heuristic pick. The LP downstream (`calculateFlows` in
 * `flow-solver.ts`) picks which producers actually run and at what rate
 * by minimising the lex objective `rawCost → buildingCount → power`.
 *
 * Items become `isRawMaterial = true` when they are in the passed
 * `rawMaterials` set (the plan's per-region raw classification),
 * user-marked manual raws, or have no surviving producers (terminal
 * leaves of the chain) — UNLESS the producer-less item is in
 * `importableItems` (Metastorage-eligible for an active route), in
 * which case it stays a balanced item so the LP's import variable can
 * supply it under the TTV budget instead of pretending infinite free
 * supply.
 *
 * `rawMaterials` is required. The caller (`calculateProductionPlan`)
 * passes the per-region raw set; tests pass whatever matches their
 * synthetic recipe shape (typically `new Set<ItemId>()` when leaf
 * items are recipe-inferred raws).
 *
 * Cycles are allowed: the LP handles them natively via balance
 * constraints (production − consumption ≥ 0). The downstream
 * `detectSCCs` is kept for rendering (backward-edge styling, prefill
 * detection), not for solving.
 */
export function buildBipartiteGraph(
  targets: Array<{ itemId: ItemId; rate: number }>,
  maps: ProductionMaps,
  rawMaterials: ReadonlySet<ItemId>,
  recipeOverrides?: Map<ItemId, RecipeId>,
  manualRawMaterials?: Set<ItemId>,
  recipeConstraints?: Map<ItemId, Set<RecipeId>>,
  importableItems?: ReadonlySet<ItemId>,
  /**
   * Thermal Bank battery fuels (see `CalculateProductionPlanOptions.
   * powerSustain`). Each available fuel's zero-output burn recipe is
   * injected as a consumer node and the fuel's production chain is
   * pulled in via the normal backward traversal — the LP's
   * power-balance row then sizes the burn variables.
   */
  powerFuels?: readonly PowerFuel[],
  /**
   * Gas-environment support recipes (1.4 vaporizer, see
   * `CalculateProductionPlanOptions.gasSustain`): map of upstream env id
   * (`Recipe.gasEnv`) → the synthetic zero-output `vaporize_*` recipe
   * that burns the env's gas. For every env referenced by a `gasEnv`
   * recipe in the graph, the vaporize recipe is injected as a consumer
   * node (same shape as burn recipes) and the gas's production chain is
   * pulled in via traversal — the calculator's sustain loop then forces
   * the vaporizer count via `LPInput.recipeMinRates`.
   */
  vaporizeRecipesByEnv?: ReadonlyMap<number, Recipe>,
  /**
   * Policy set of raws that MAY also be produced by a recipe (`@/data`'s
   * `producibleRaws` — every raw except `costlessRaws`). A raw in this
   * set that has ≥1 surviving producer under the current constraints is
   * NOT short-circuited as an infinite leaf: it joins `graph.producibleRaws`
   * and gets its producers added like a normal item, while keeping
   * `isRawMaterial: true`. The downstream LP gives it a balance row + a
   * capped vent/mine-supply variable. Producer-less members (ores, etc.)
   * fall through to the normal raw-leaf handling. Absent = today's
   * behaviour (no raw is producible).
   */
  producibleRaws?: ReadonlySet<ItemId>,
): BipartiteGraph {
  const graph: BipartiteGraph = {
    itemNodes: new Map(),
    recipeNodes: new Map(),
    itemConsumedBy: new Map(),
    recipeInputs: new Map(),
    recipeOutputs: new Map(),
    targets: new Set(targets.map((t) => t.itemId)),
    rawMaterials: new Set(),
    producibleRaws: new Set(),
  };

  const visitedItems = new Set<ItemId>();
  const activePins = new Map(
    [...(recipeOverrides ?? [])].filter(([itemId, id]) =>
      maps.recipeMap.get(id)?.outputs.some((output) => output.itemId === itemId),
    ),
  );

  // A projector reached through one output may have an independently
  // switchable lane for another. Apply that item's producer selection to
  // the lane too, keeping its matching ingredient and capacity group aligned.
  function selectOutputLanes(recipe: Recipe): Recipe {
    if (!recipe.independentOutputs || (!activePins.size && !recipeConstraints?.size)) {
      return recipe;
    }
    const keep = recipe.outputs.map(({ itemId }) => {
      const pin = activePins.get(itemId);
      return pin ? pin === recipe.id : !recipeConstraints?.get(itemId)?.has(recipe.id);
    });
    if (keep.every(Boolean)) return recipe;
    const feeds = recipe.inputs.filter(({ itemId }) => itemId !== recipe.fixedInput);
    return {
      ...recipe,
      inputs: [
        ...feeds.filter((_, index) => keep[index]),
        ...recipe.inputs.filter(({ itemId }) => itemId === recipe.fixedInput),
      ],
      outputs: recipe.outputs.filter((_, index) => keep[index]),
      outputLoadGroups: recipe.outputLoadGroups?.filter((_, index) => keep[index]),
    };
  }

  function traverse(itemId: ItemId) {
    if (visitedItems.has(itemId)) return;
    visitedItems.add(itemId);

    const item = getOrThrow(maps.itemMap, itemId, "Item");

    const isRaw =
      rawMaterials.has(itemId) ||
      (manualRawMaterials?.has(itemId) ?? false);

    graph.itemNodes.set(itemId, { itemId, item, isRawMaterial: isRaw });

    if (isRaw) {
      // A producible raw (policy: non-costless raw) that has an actual
      // producer under the current constraints becomes a balanced item
      // fed by a capped vent/mine-supply LP variable — NOT an infinite
      // leaf. It keeps `isRawMaterial: true` (still vent-sourced for
      // pickups/power) but its producers are added below and it is
      // recorded in `graph.producibleRaws` (disjoint from
      // `graph.rawMaterials`). Producer-less producible raws (ores, sand,
      // muck) and every non-producible raw fall through to the normal
      // infinite-leaf handling.
      const producibleProducers = producibleRaws?.has(itemId)
        ? availableProducersFor(
            itemId,
            maps.recipeMap.values(),
            recipeOverrides,
            recipeConstraints,
          )
        : [];
      if (producibleProducers.length === 0) {
        graph.rawMaterials.add(itemId);
        return;
      }
      graph.producibleRaws.add(itemId);
      // fall through to add producers (recomputed once below — cheap,
      // only reached for the ≤2 producible raws with active producers)
    }

    const producers = availableProducersFor(
      itemId,
      maps.recipeMap.values(),
      recipeOverrides,
      recipeConstraints,
    );

    if (producers.length === 0) {
      // Metastorage-importable items stay BALANCED items even with no
      // local producer: the LP's import variable is their only supply,
      // bounded by the route's TTV budget. Promoting them to raw would
      // grant infinite free supply and bypass the budget entirely.
      if (importableItems?.has(itemId)) return;
      // No way to produce this item under current constraints — treat as
      // a chain-terminating raw. Downstream LP sees infinite supply for
      // it (raws are excluded from balance constraints).
      graph.itemNodes.get(itemId)!.isRawMaterial = true;
      graph.rawMaterials.add(itemId);
      return;
    }

    // Add ALL surviving producers as recipe nodes and recurse on the
    // union of their inputs. Cycles are detected post-hoc by Tarjan SCC.
    for (const candidate of producers) {
      const producer = graph.recipeNodes.get(candidate.id)?.recipe ?? selectOutputLanes(candidate);
      const facility = getOrThrow(
        maps.facilityMap,
        producer.facilityId,
        "Facility",
      );

      if (!graph.recipeNodes.has(producer.id)) {
        graph.recipeNodes.set(producer.id, {
          recipeId: producer.id,
          recipe: producer,
          facility,
        });
        graph.recipeInputs.set(producer.id, new Set());
        graph.recipeOutputs.set(producer.id, new Set());
      }

      // Stage all outputs (primary + byproducts) as item nodes so the
      // LP sees their balance constraints. Byproducts that have no
      // demand downstream simply have `min: 0` constraints (LP-optimal
      // drives them to 0).
      producer.outputs.forEach((out) => {
        graph.recipeOutputs.get(producer.id)!.add(out.itemId);
        if (!graph.itemNodes.has(out.itemId)) {
          const outItem = maps.itemMap.get(out.itemId);
          if (outItem) {
            graph.itemNodes.set(out.itemId, {
              itemId: out.itemId,
              item: outItem,
              isRawMaterial: false,
            });
          }
        }
      });

      producer.inputs.forEach((input) => {
        graph.recipeInputs.get(producer.id)!.add(input.itemId);
        if (!graph.itemConsumedBy.has(input.itemId)) {
          graph.itemConsumedBy.set(input.itemId, new Set());
        }
        graph.itemConsumedBy.get(input.itemId)!.add(producer.id);

        traverse(input.itemId);
      });
    }
  }

  targets.forEach(({ itemId }) => traverse(itemId));

  // ── Pre-LP power-burn-recipe injection ──────────────────────────────
  //
  // Burn recipes are consumer-only (zero outputs) so target-rooted
  // traversal can never reach them — same structural reason as disposal
  // recipes below. Unlike disposal, the fuel item itself is usually NOT
  // in the graph yet: pulling in a burn recipe means pulling in the
  // fuel's whole production chain via `traverse`.
  //
  // **Availability guard** (checked BEFORE traversing): a fuel is
  // injectable only when its item can actually be supplied — it has at
  // least one surviving producer, is a raw, a manual raw, or is
  // Metastorage-importable. Without the guard, traversing an
  // unproducible fuel would auto-promote it to raw (the chain-leaf
  // rule in `traverse`), granting the LP infinite FREE batteries —
  // free power. Skipped fuels simply don't participate; if none
  // survive, the calculator emits a `power-sustain-unavailable`
  // warning and the LP runs without a power-balance row.
  //
  // Ordering: MUST run before disposal injection — battery chains can
  // emit forced-disposal byproducts (e.g. sewage), and the disposal
  // pass seeds from the item nodes present in the graph.
  if (powerFuels && powerFuels.length > 0) {
    injectPowerBurnRecipes(
      graph,
      maps,
      powerFuels,
      traverse,
      rawMaterials,
      manualRawMaterials,
      recipeOverrides,
      recipeConstraints,
      importableItems,
    );
  }

  // ── Pre-LP vaporize-recipe injection (1.4 gas environments) ─────────
  //
  // Env-gated recipes (`Recipe.gasEnv`) need a Gas Dispersing Unit aura
  // to run; the vaporizer burns the env's gas at 6/min, always-on. The
  // `vaporize_*` recipes are consumer-only (zero outputs) so — like the
  // burn/disposal recipes — target-rooted traversal can never reach
  // them. For every env referenced by a recipe currently in the graph,
  // inject its vaporize recipe and pull the gas's chain in.
  //
  // Same availability guard as fuels (checked BEFORE traversal so an
  // unsuppliable gas never gets raw-promoted into free supply). Envs
  // whose gas isn't suppliable are skipped — the calculator emits a
  // `gas-env-unavailable` warning when an env recipe is ACTIVE without
  // its vaporize recipe in the graph.
  //
  // Loop-until-stable: an injected gas chain could itself contain
  // env-gated recipes (not the case in 1.4 data, but the fixpoint is
  // cheap and future-proof). Runs BEFORE disposal injection so any
  // forced-disposal byproducts of injected chains get disposers.
  if (vaporizeRecipesByEnv && vaporizeRecipesByEnv.size > 0) {
    const injectedEnvs = new Set<number>();
    for (;;) {
      const wantedEnvs = new Set<number>();
      for (const node of graph.recipeNodes.values()) {
        const env = node.recipe.gasEnv;
        if (env !== undefined && env > 0 && !injectedEnvs.has(env)) {
          wantedEnvs.add(env);
        }
      }
      let progressed = false;
      for (const env of wantedEnvs) {
        injectedEnvs.add(env);
        const recipe = vaporizeRecipesByEnv.get(env);
        if (!recipe) continue;
        const gasInput = recipe.inputs[0];
        if (!gasInput || !maps.itemMap.has(gasInput.itemId)) continue;
        const gasItemId = gasInput.itemId;

        const suppliable =
          rawMaterials.has(gasItemId) ||
          (manualRawMaterials?.has(gasItemId) ?? false) ||
          (importableItems?.has(gasItemId) ?? false) ||
          availableProducersFor(
            gasItemId,
            maps.recipeMap.values(),
            recipeOverrides,
            recipeConstraints,
          ).length > 0;
        if (!suppliable) continue;

        const facility = maps.facilityMap.get(recipe.facilityId);
        if (!facility) {
          if (import.meta.env?.DEV) {
            console.warn(
              `[GAS-ENV] vaporize recipe ${recipe.id}: facility ${recipe.facilityId} missing from facilityMap; skipping`,
            );
          }
          continue;
        }
        if (graph.recipeNodes.has(recipe.id)) continue;

        traverse(gasItemId);

        graph.recipeNodes.set(recipe.id, {
          recipeId: recipe.id,
          recipe,
          facility,
        });
        graph.recipeInputs.set(
          recipe.id,
          new Set(recipe.inputs.map((i) => i.itemId)),
        );
        graph.recipeOutputs.set(recipe.id, new Set());
        for (const input of recipe.inputs) {
          if (!graph.itemConsumedBy.has(input.itemId)) {
            graph.itemConsumedBy.set(input.itemId, new Set());
          }
          graph.itemConsumedBy.get(input.itemId)!.add(recipe.id);
        }
        progressed = true;
      }
      if (!progressed) break;
    }
  }

  // ── Pre-LP disposal-recipe injection ────────────────────────────────
  //
  // Target-rooted traversal only adds recipes that PRODUCE items needed
  // for a target — zero-output disposal recipes (Liquid Cleaner; Sewage
  // Inlet's DISPOSAL variant) never enter the graph that way. Sewage
  // Inlet's BYPRODUCT variant (which produces xiranite_poly) similarly
  // only enters if xiranite_poly is reachable from a target. The result
  // is that the LP can't reason about disposal at all unless we pull
  // those recipes in here.
  //
  // The injection rule: for every forced-disposal item in the graph
  // (excluding raws), pull in every consumer recipe from
  // `availableProducersFor`-compatible sources whose outputs are either
  // empty OR entirely forced-disposal items. The "outputs are all
  // forced-disposal" gate is what lets BYPRODUCT recipes participate
  // without dragging in arbitrary downstream chains — we trust the LP
  // to handle the new disposal item via the same mechanism, recursing
  // until we hit pure zero-output disposers.
  //
  // **Forced-disposal item set** (`@/data/index.ts:forcedDisposalItems`)
  // today is three items: `item_liquid_sewage`,
  // `item_liquid_xiranite_poly`, `item_liquid_xiranite_lowpoly`. Of
  // these, only sewage + xiranite_poly are observable in current plans
  // (Sewage Inlet's BYPRODUCT variant produces xiranite_poly, which
  // routes through the Cleaner's xiranite_poly disposer).
  // `xiranite_lowpoly` has no producer in the current shipping data,
  // so it never enters the graph today — but the cascade handles it
  // when it does (e.g. a future POOL_LIQUID_XIRANITE_POLY pool recipe
  // producing both poly + lowpoly as byproducts).
  //
  // Termination: a visited set guards against revisiting an item;
  // cascading from sewage→xiranite_poly→… always lands at a zero-output
  // disposer in finite steps (in current data, `liquid_cleaner_1` is
  // the terminal sink for all three forced-disposal items).
  //
  // Recipe-availability gating: the disposal recipes still pass through
  // `availableProducersFor`-style filters (recipeConstraints) so that
  // the App-layer's structure-variant filter (drop one of the two
  // LIQUID_CLEAN_GATE_1 variants) is honoured. We deliberately bypass the
  // `recipeOverrides` pin check (disposal isn't pin-eligible) and the
  // dismantler fallback (dismantle recipes can't be disposal recipes —
  // their inputs start with `item_fbottle_*`, not a forced-disposal
  // item).
  injectDisposalRecipesIntoGraph(graph, maps, recipeConstraints);

  return graph;
}

/**
 * Add disposal recipes (zero-output OR forced-disposal-only-output)
 * that consume any forced-disposal item present in the graph. Mutates
 * `graph` in place. See `buildBipartiteGraph` for the rationale.
 *
 * Performance: O((D × R) + cascade) where D = number of forced-disposal
 * items in the graph (≤ |forcedDisposalItems|) and R = total
 * recipes. Trivial at our scale.
 */
function injectDisposalRecipesIntoGraph(
  graph: BipartiteGraph,
  maps: ProductionMaps,
  recipeConstraints: Map<ItemId, Set<RecipeId>> | undefined,
): void {
  // Note: variant-recipe filtering is owned by `calculator.ts`'s
  // pre-filter on `maps.recipeMap` (and mirrors the App.tsx-side
  // filter). By the time we get here, opt-in variant recipes whose
  // facility has no positive cap are already absent from
  // `maps.recipeMap.values()` — no in-builder filter needed.

  // Seed the queue with forced-disposal items already in the graph
  // (and not raws — a raw forced-disposal item has infinite supply, no
  // disposal needed).
  const queue: ItemId[] = [];
  const visited = new Set<ItemId>();
  for (const itemId of graph.itemNodes.keys()) {
    if (!forcedDisposalItems.has(itemId)) continue;
    if (graph.itemNodes.get(itemId)!.isRawMaterial) continue;
    queue.push(itemId);
    visited.add(itemId);
  }

  while (queue.length > 0) {
    const itemId = queue.shift()!;

    for (const recipe of maps.recipeMap.values()) {
      // Filter 1: recipe must consume `itemId`.
      if (!recipe.inputs.some((i) => i.itemId === itemId)) continue;

      // Filter 2: recipe must be "disposal-shaped" — either zero outputs
      // (a pure sink) or every output must itself be a forced-disposal
      // item (we'll cascade-handle them below). This keeps the
      // injection contained: an arbitrary multi-output recipe that
      // happens to consume sewage as a side input (e.g. POOL_LIQUID_
      // XIRANITE_POLY consumes sewage but produces xiranite_poly +
      // xiranite_lowpoly — BOTH forced-disposal, so it qualifies) is
      // included; one consuming sewage to produce something useful
      // would already be in the graph via target-rooted traversal.
      const isDisposalShape =
        recipe.outputs.length === 0 ||
        recipe.outputs.every((o) => forcedDisposalItems.has(o.itemId));
      if (!isDisposalShape) continue;

      // Filter 3: honour recipeConstraints (the App-layer's structure-
      // variant filter lives here). We can't reuse `availableProducersFor`
      // directly because it's keyed on output items, but the per-item
      // exclusion semantics are the same.
      let excluded = false;
      for (const out of recipe.outputs) {
        const ex = recipeConstraints?.get(out.itemId);
        if (ex?.has(recipe.id)) {
          excluded = true;
          break;
        }
      }
      if (excluded) continue;
      // Also honour exclusions keyed under the consumed item itself
      // (covers zero-output recipes — `outputs` loop above yields no
      // iterations to check).
      const exForInput = recipeConstraints?.get(itemId);
      if (exForInput?.has(recipe.id)) continue;

      // Filter 4: skip if already in the graph (target traversal may
      // have added it for non-zero-output cases).
      if (graph.recipeNodes.has(recipe.id)) continue;

      const facility = maps.facilityMap.get(recipe.facilityId);
      if (!facility) continue;

      // Add recipe node + wire up edges.
      graph.recipeNodes.set(recipe.id, {
        recipeId: recipe.id,
        recipe,
        facility,
      });
      graph.recipeInputs.set(recipe.id, new Set(recipe.inputs.map((i) => i.itemId)));
      graph.recipeOutputs.set(recipe.id, new Set(recipe.outputs.map((o) => o.itemId)));
      for (const input of recipe.inputs) {
        if (!graph.itemConsumedBy.has(input.itemId)) {
          graph.itemConsumedBy.set(input.itemId, new Set());
        }
        graph.itemConsumedBy.get(input.itemId)!.add(recipe.id);
        // Make sure the input item has a node — disposal recipes can
        // reference items that target traversal didn't visit (e.g.
        // xiranite_lowpoly when only sewage was target-reachable).
        if (!graph.itemNodes.has(input.itemId)) {
          const inputItem = maps.itemMap.get(input.itemId);
          if (inputItem) {
            graph.itemNodes.set(input.itemId, {
              itemId: input.itemId,
              item: inputItem,
              isRawMaterial: false,
            });
          }
        }
      }
      for (const output of recipe.outputs) {
        if (!graph.itemNodes.has(output.itemId)) {
          const outputItem = maps.itemMap.get(output.itemId);
          if (outputItem) {
            graph.itemNodes.set(output.itemId, {
              itemId: output.itemId,
              item: outputItem,
              isRawMaterial: false,
            });
          }
        }
        // Enqueue newly-introduced forced-disposal items so we cascade
        // until every disposal chain terminates at a pure sink.
        if (
          forcedDisposalItems.has(output.itemId) &&
          !visited.has(output.itemId)
        ) {
          visited.add(output.itemId);
          queue.push(output.itemId);
        }
      }
    }
  }
}

/**
 * Inject the available Thermal Bank burn recipes as consumer nodes and
 * pull each fuel's production chain into the graph. Mutates `graph` in
 * place. See the call site in `buildBipartiteGraph` for the rationale
 * and the availability-guard contract.
 *
 * A burn recipe is added only when:
 *   1. its fuel item exists in `maps.itemMap`,
 *   2. the fuel is suppliable (producer / raw / manual raw / importable),
 *   3. its facility exists in `maps.facilityMap`, and
 *   4. the recipe isn't already in the graph (defensive).
 *
 * Consumer-only recipes are pure sinks in the SCC digraph (recipe →
 * output edges don't exist), so this injection can never create cycles.
 */
function injectPowerBurnRecipes(
  graph: BipartiteGraph,
  maps: ProductionMaps,
  powerFuels: readonly PowerFuel[],
  traverse: (itemId: ItemId) => void,
  rawMaterials: ReadonlySet<ItemId>,
  manualRawMaterials: Set<ItemId> | undefined,
  recipeOverrides: Map<ItemId, RecipeId> | undefined,
  recipeConstraints: Map<ItemId, Set<RecipeId>> | undefined,
  importableItems: ReadonlySet<ItemId> | undefined,
): void {
  for (const fuel of powerFuels) {
    const recipe = fuel.recipe;
    const fuelInput = recipe.inputs[0];
    if (!fuelInput || !maps.itemMap.has(fuelInput.itemId)) continue;
    const fuelItemId = fuelInput.itemId;

    // Availability guard — see call-site comment. Checked BEFORE
    // traversal so an unproducible fuel never gets raw-promoted.
    const suppliable =
      rawMaterials.has(fuelItemId) ||
      (manualRawMaterials?.has(fuelItemId) ?? false) ||
      (importableItems?.has(fuelItemId) ?? false) ||
      availableProducersFor(
        fuelItemId,
        maps.recipeMap.values(),
        recipeOverrides,
        recipeConstraints,
      ).length > 0;
    if (!suppliable) continue;

    const facility = maps.facilityMap.get(recipe.facilityId);
    if (!facility) {
      if (import.meta.env?.DEV) {
        console.warn(
          `[POWER] burn recipe ${recipe.id}: facility ${recipe.facilityId} missing from facilityMap; skipping`,
        );
      }
      continue;
    }
    if (graph.recipeNodes.has(recipe.id)) continue;

    // Pull the fuel's production chain into the graph (no-op when the
    // item is already visited — e.g. the fuel is itself a target).
    traverse(fuelItemId);

    graph.recipeNodes.set(recipe.id, {
      recipeId: recipe.id,
      recipe,
      facility,
    });
    graph.recipeInputs.set(
      recipe.id,
      new Set(recipe.inputs.map((i) => i.itemId)),
    );
    graph.recipeOutputs.set(recipe.id, new Set());
    for (const input of recipe.inputs) {
      if (!graph.itemConsumedBy.has(input.itemId)) {
        graph.itemConsumedBy.set(input.itemId, new Set());
      }
      graph.itemConsumedBy.get(input.itemId)!.add(recipe.id);
    }
  }
}

export function detectSCCs(graph: BipartiteGraph): SCCInfo[] {
  const sccs: SCCInfo[] = [];
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  let index = 0;

  function strongConnect(nodeId: string, nodeType: "item" | "recipe") {
    indices.set(nodeId, index);
    lowlinks.set(nodeId, index);
    index++;
    stack.push(nodeId);
    onStack.add(nodeId);

    const successors: Array<[string, "item" | "recipe"]> = [];

    if (nodeType === "item") {
      const consumerRecipes = graph.itemConsumedBy.get(nodeId as ItemId);
      if (consumerRecipes) {
        consumerRecipes.forEach((recipeId) => {
          successors.push([recipeId, "recipe"]);
        });
      }
    } else {
      const outputs = graph.recipeOutputs.get(nodeId as RecipeId);
      if (outputs) {
        outputs.forEach((itemId) => {
          successors.push([itemId, "item"]);
        });
      }
    }

    successors.forEach(([succId, succType]) => {
      if (!indices.has(succId)) {
        strongConnect(succId, succType);
        lowlinks.set(
          nodeId,
          Math.min(lowlinks.get(nodeId)!, lowlinks.get(succId)!),
        );
      } else if (onStack.has(succId)) {
        lowlinks.set(
          nodeId,
          Math.min(lowlinks.get(nodeId)!, indices.get(succId)!),
        );
      }
    });

    if (lowlinks.get(nodeId) === indices.get(nodeId)) {
      const sccItems = new Set<ItemId>();
      const sccRecipes = new Set<RecipeId>();

      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);

        if (graph.itemNodes.has(w as ItemId)) {
          sccItems.add(w as ItemId);
        } else {
          sccRecipes.add(w as RecipeId);
        }
      } while (w !== nodeId);

      if (sccItems.size + sccRecipes.size > 1) {
        const externalInputs = new Set<ItemId>();

        sccRecipes.forEach((recipeId) => {
          const inputs = graph.recipeInputs.get(recipeId) || new Set();
          inputs.forEach((inputItemId) => {
            if (!sccItems.has(inputItemId)) {
              externalInputs.add(inputItemId);
            }
          });
        });

        const sccInfo: SCCInfo = {
          id: `scc-${Array.from(sccItems).sort().join("-")}`,
          items: sccItems,
          recipes: sccRecipes,
          externalInputs,
        };

        if (import.meta.env?.DEV) {
          console.log(`[SCC] Detected cycle: ${sccInfo.id}`);
          console.log(`  Items (${sccItems.size}):`, Array.from(sccItems));
          console.log(
            `  Recipes (${sccRecipes.size}):`,
            Array.from(sccRecipes),
          );
          console.log(
            `  External inputs (${externalInputs.size}):`,
            Array.from(externalInputs),
          );
        }

        sccs.push(sccInfo);
      }
    }
  }

  graph.itemNodes.forEach((_, itemId) => {
    if (!indices.has(itemId)) {
      strongConnect(itemId, "item");
    }
  });

  if (import.meta.env?.DEV) {
    console.log(`[SCC] Total SCCs detected: ${sccs.length}`);
  }
  return sccs;
}
