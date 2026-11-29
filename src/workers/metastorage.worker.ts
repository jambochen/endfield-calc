import { calculateFlows } from "@/lib/flow-solver";
import type { LPMetastorageImport } from "@/lib/lp-solver";

export type CandidateBatch = {
  args: Parameters<typeof calculateFlows>;
  candidates: LPMetastorageImport[];
};

export type CandidateBatchReply =
  | { results: Awaited<ReturnType<typeof calculateFlows>>[] }
  | { error: string };

self.onmessage = async ({ data }: MessageEvent<CandidateBatch>) => {
  try {
    const selected = data.args[7] ?? [];
    const results = [];
    for (const candidate of data.candidates) {
      data.args[7] = [...selected, candidate];
      const result = await calculateFlows(...data.args);
      if (result.metrics.failureReason === "solver_error") throw new Error("Candidate solver failed");
      results.push(result);
    }
    self.postMessage({ results } satisfies CandidateBatchReply);
  } catch (error) {
    self.postMessage({ error: String(error) } satisfies CandidateBatchReply);
  }
};
