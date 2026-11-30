import { expect, it } from "vitest";
import { items, MAX_TARGETS } from "@/data";
import { decodePlanFile, decodePlanHash } from "@/lib/plan-draft";

it("rejects a partial v1 save before returning a replacement", () => {
  expect(() => decodePlanFile({version: "1", targets: []})).toThrow();
});

it("restores the same bounded targets and legacy defaults through both formats", () => {
  const targets = items.slice(0, MAX_TARGETS + 1).map(({ id }) => ({ itemId: id, rate: 2, locked: true }));
  const hash = new URLSearchParams({ t: targets.map(t => t.itemId + ":2l").join(",") });
  const file = decodePlanFile({version: "1", targets, recipeOverrides: {}, manualRawMaterials: [], ceilMode: false});
  expect(file.targets).toEqual(targets.slice(0, MAX_TARGETS));
  expect(decodePlanHash(hash.toString())).toEqual(file);
});
