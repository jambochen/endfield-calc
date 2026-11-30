import type { FacilityId, ItemId, RecipeId } from "@/types";
import type { BipartiteGraph, ProductionMaps, SCCInfo } from "./calculator-types";
import { calculateFlows } from "./flow-solver";
import type { LPInput, LPMetastorageImport } from "./lp-solver";

export interface RouteProblem {
  graph: BipartiteGraph;
  sccs: SCCInfo[];
  maps: ProductionMaps;
  targetRates: Map<ItemId, number>;
  manualRawMaterials?: Set<ItemId>;
  rawCaps?: ReadonlyMap<ItemId, number>;
  facilityCaps?: ReadonlyMap<FacilityId, number>;
  powerBalance?: { generationByRecipe: ReadonlyMap<RecipeId, number> };
  sustainLP?: Pick<LPInput, "recipeMinRates" | "envCoverage">;
}

export function solveRoute(problem: RouteProblem, imports: readonly LPMetastorageImport[]) {
  return calculateFlows(problem.graph, problem.sccs, problem.targetRates, problem.maps,
    problem.manualRawMaterials, problem.rawCaps, problem.facilityCaps, imports, problem.powerBalance, problem.sustainLP);
}

export interface CandidateBatch {
  problem: RouteProblem;
  selected: readonly LPMetastorageImport[];
  candidates: LPMetastorageImport[];
}

export async function solveBatch({problem, selected, candidates}: CandidateBatch) {
  const results = [];
  for (const candidate of candidates) results.push(await solveRoute(problem, [...selected, candidate]));
  return results;
}
