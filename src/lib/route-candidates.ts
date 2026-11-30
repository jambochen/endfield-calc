import type { LPMetastorageImport } from "./lp-solver";
import { solveBatch, type RouteProblem, type CandidateBatch, type solveRoute } from "./route-problem";
export { solveRoute, type RouteProblem } from "./route-problem";
import type { CandidateBatchReply } from "../workers/metastorage.worker";

export type FlowSolveResult = Awaited<ReturnType<typeof solveRoute>>;

// Each worker owns a HiGHS instance. Keep candidates in their original order
// when comparing results because the tolerance-based ranking is order-sensitive.
async function parallelRouteSolves(
  problem: RouteProblem,
  selected: readonly LPMetastorageImport[],
  candidates: LPMetastorageImport[],
): Promise<FlowSolveResult[] | undefined> {
  const workers: Worker[] = [];
  const count = Math.min(4, (globalThis.navigator?.hardwareConcurrency ?? 1) - 1);
  // Small continuous LPs cost less than loading and cloning a worker batch.
  if (typeof Worker === "undefined" || count < 2 || candidates.length < 8) return;
  if (![...problem.graph.recipeNodes.values()].some(node => node.recipe.fixedInput)) return;
  try {
    const size = Math.ceil(candidates.length / count);
    const batches: Promise<FlowSolveResult[]>[] = [];
    for (let start = 0; start < candidates.length; start += size) {
      batches.push(new Promise((resolve, reject) => {
        const worker = new Worker(new URL("../workers/metastorage.worker.ts", import.meta.url), { type: "module" });
        workers.push(worker);
        worker.onerror = reject;
        worker.onmessageerror = reject;
        worker.onmessage = ({ data }: MessageEvent<CandidateBatchReply>) => {
          if ("error" in data) reject(new Error(data.error));
          else resolve(data.results);
        };
        worker.postMessage({ problem, selected, candidates: candidates.slice(start, start + size) } satisfies CandidateBatch);
      }));
    }
    return (await Promise.all(batches)).flat();
  } catch {
    // Restricted browsers can reject nested workers or their WASM loads.
    return undefined;
  } finally {
    for (const worker of workers) worker.terminate();
  }
}


export async function evaluateRouteCandidates(problem: RouteProblem, selected: readonly LPMetastorageImport[], candidates: LPMetastorageImport[]) {
  return await parallelRouteSolves(problem, selected, candidates) ?? solveBatch({ problem, selected, candidates });
}
