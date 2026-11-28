/// <reference types="node" />
// Benchmark on representative plans.
// Run: pnpm run baseline-bench
//
// N=10 iterations per scenario; first 3 discarded as JIT warmup; median +
// stddev computed over the remaining 7. Same script must run unchanged on
// both branches for a fair compare — use only stable cross-branch APIs.
import process from "node:process";
import { calculateProductionPlan } from "@/lib/calculator";
import { initHighs } from "@/lib/highs-singleton";
import { items, recipes, facilities, rawMaterialSources } from "@/data";
import { ItemId } from "@/types/constants";

export async function run() {
  const rawMaterials = new Set(rawMaterialSources.keys());
  // Silence verbose calculator logging during benchmarks (HiGHS solver
  // internals + [GLOBAL_FLOW] / [PREFILL] dev logs). Set QUIET=0 to see them.
  const origLog = console.log;
  const origWarn = console.warn;
  const silent = process.env.QUIET !== "0";
  const muted = () => {};
  if (silent) {
    console.log = muted;
    console.warn = muted;
  }
  const log = (...args: unknown[]) => origLog(...args);

  const N = 10;
  const WARMUP = 3;

  await initHighs();

  type Scenario = { name: string; targets: { itemId: ItemId; rate: number }[] };

  const SCENARIOS: Scenario[] = [
    {
      name: "Xircon @ 60/min (typical workload)",
      targets: [{ itemId: ItemId.ITEM_XIRANITE_POLY, rate: 60 }],
    },
    {
      name: "3-target (Hetonite + Battery + Syringe)",
      targets: [
        { itemId: ItemId.ITEM_COPPER_ENR_CMPT, rate: 6 },
        { itemId: ItemId.ITEM_PROC_BATTERY_5, rate: 6 },
        { itemId: ItemId.ITEM_BOTTLED_REC_HP_5, rate: 6 },
      ],
    },
    {
      name: "12-target Xiranite over-production (worst case)",
      targets: [
        { itemId: ItemId.ITEM_PROC_BATTERY_5, rate: 11.5 },
        { itemId: ItemId.ITEM_BOTTLED_REC_HP_5, rate: 1 },
        { itemId: ItemId.ITEM_EQUIP_SCRIPT_4_2, rate: 1 },
        { itemId: ItemId.ITEM_COPPER_ENR_CMPT, rate: 2 },
        { itemId: ItemId.ITEM_XIRANITE_ENR_POWDER, rate: 3 },
        { itemId: ItemId.ITEM_EQUIP_SCRIPT_4, rate: 1 },
        { itemId: ItemId.ITEM_EQUIP_SCRIPT_4_1, rate: 1.5 },
        { itemId: ItemId.ITEM_COPPER_CMPT, rate: 2.5 },
        { itemId: ItemId.ITEM_COPPER_BOTTLE, rate: 1.25 },
        { itemId: ItemId.ITEM_XIRANITE_POWDER, rate: 8 },
        { itemId: ItemId.ITEM_LIQUID_XIRANITE, rate: 1 },
        { itemId: ItemId.ITEM_LIQUID_XIRANITE_ENR, rate: 1 },
      ],
    },
  ];

  const NAME_PAD = 52;

  log(
    `\nN=${N} runs/scenario, first ${WARMUP} discarded as warmup, ${N - WARMUP} timed.\n`,
  );
  log(
    "scenario".padEnd(NAME_PAD) +
      "  median    mean     min     max  stddev   (ms)",
  );
  log("─".repeat(NAME_PAD + 48));

  for (const scenario of SCENARIOS) {
    const times: number[] = [];
    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      await calculateProductionPlan(
        scenario.targets,
        items,
        recipes,
        facilities,
        { rawMaterials },
      );
      times.push(performance.now() - t0);
    }
    const timed = times.slice(WARMUP);
    const sorted = [...timed].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    const mean = timed.reduce((s, t) => s + t, 0) / timed.length;
    const variance =
      timed.reduce((s, t) => s + (t - mean) ** 2, 0) / timed.length;
    const stddev = Math.sqrt(variance);

    log(
      `${scenario.name.padEnd(NAME_PAD)}  ${median.toFixed(1).padStart(6)}  ${mean.toFixed(1).padStart(6)}  ${min.toFixed(1).padStart(6)}  ${max.toFixed(1).padStart(6)}  ${stddev.toFixed(1).padStart(6)}`,
    );
  }

  console.log = origLog;
  console.warn = origWarn;
}
