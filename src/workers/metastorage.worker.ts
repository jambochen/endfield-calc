import { solveBatch, type CandidateBatch } from "@/lib/route-problem";

export type CandidateBatchReply =
  | { results: Awaited<ReturnType<typeof solveBatch>> }
  | { error: string };

self.onmessage = async ({ data }: MessageEvent<CandidateBatch>) => {
  try {
    const results = await solveBatch(data);
    if (results.some(result => result.metrics.failureReason === "solver_error")) {
      throw new Error("Candidate solver failed");
    }
    self.postMessage({ results } satisfies CandidateBatchReply);
  } catch (error) {
    self.postMessage({ error: String(error) } satisfies CandidateBatchReply);
  }
};
