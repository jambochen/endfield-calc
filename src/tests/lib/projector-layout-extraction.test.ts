import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as paths from "../../../scripts/lib/paths";
import { expect, test, vi } from "vitest";
import { computeAutoModeled, matchProjectionLanes } from "../../../scripts/lib/modeled-sets";

test("endpoint lanes match feed, product and capacity group regardless of source order", () => {
  const lane = (feed: string, group: number, amount: number) => ({
    feed: { itemId: feed, amount }, product: { itemId: "copper", amount }, group,
  });
  const center = [lane("ore", 0, 10), lane("powder", 0, 10), lane("ore", 1, 10)];
  const ends = [lane("ore", 1, 3), lane("powder", 0, 4), lane("ore", 0, 5)];
  expect(matchProjectionLanes(center, ends)?.map(pair => pair.endpoint.product.amount)).toEqual([5, 4, 3]);
  expect(matchProjectionLanes(center, [ends[0], ends[0], ends[2]])).toBeUndefined();
});

test("a mixed chain only covers layouts built from its accepted modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "projector-tables-"));
  const path = vi.spyOn(paths, "tablePath").mockImplementation(name => join(dir, name));
  try {
    const modes = ["a", "b", "c"];
    const range = { width: 1, depth: 1, x: 2, z: 0 };
    const base = { selectableFormationIds: modes, consumeRate: 6, consumeItem: "fuel" };
    const transfers = modes.flatMap(mode => ["copper", "powder"].map(product => ({
      formationId: mode, fromItemId: mode + "_ore", toItemId: product,
      transferChances: [100, 200, 300, mode === "c" && product === "powder" ? 500 : 400],
    })));
    const tables = {
      FactoryFormationStakeTable: { single: { ...base, ranges: [range] },
        dual: { ...base, ranges: [range, { ...range, x: 0, z: 2 }] } },
      FactoryFormationTransferTable: transfers,
      FactoryMachineCraftTable: transfers.flatMap(t => [1, 2, 3, 4].map(level => ({
        id: `formation_${t.formationId}_${t.toItemId}_${level}`, machineId: "single", progressRound: 1,
      }))),
      FactoryFormationCombinationTable: {}, FactoryFluidConsumeTable: {}, FactoryConst: { facFormationEffectInterval: 1000 },
    };
    for (const [name, table] of Object.entries(tables)) writeFileSync(join(dir, name), JSON.stringify(table));
    const { autoRecipes } = computeAutoModeled();
    const cover = "formation_dual_straight_chain_mixed";
    expect(autoRecipes.find(r => r.id === cover)?.chainEndpointLoads).toEqual([0.5, 0.5]);
    expect(autoRecipes.find(r => r.id === "formation_dual_center_a_corners_a_and_b")?.coveredByLayout).toBe(cover);
    for (const id of ["formation_dual_center_a_corners_a_and_c", "formation_dual_center_c_corners_a_and_b"]) {
      expect(autoRecipes.find(r => r.id === id)).toBeDefined();
      expect(autoRecipes.find(r => r.id === id)?.coveredByLayout).toBeUndefined();
    }
  } finally {
    path.mockRestore();
    rmSync(dir, { recursive: true });
  }
});
