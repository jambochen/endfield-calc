import { expect, it } from "vitest";
import { items, recipes, MAX_TARGETS } from "@/data";
import { decodePlanFile, decodePlanHash, encodePlanFile, serializeHash } from "@/lib/plan-draft";

const itemId = recipes[0].outputs[0].itemId;
const legacy = {
  version: "1", targets: [{ itemId, rate: 2, locked: true }],
  recipeOverrides: { [itemId]: recipes[0].id }, manualRawMaterials: [items[0].id], ceilMode: false,
};

it("rejects a v1 save missing its recipe overrides", () => {
  expect(() => decodePlanFile({ ...legacy, recipeOverrides: undefined })).toThrow();
});

it("preserves targets, pins and manual raws across file and link round trips", () => {
  const draft = decodePlanFile(legacy);
  expect(decodePlanHash(serializeHash(draft))).toEqual(draft);
  expect(decodePlanFile(JSON.parse(JSON.stringify(encodePlanFile(draft))))).toEqual(draft);
  expect(draft.recipeOverrides.get(itemId)).toBe(recipes[0].id);
  expect(draft.manualRawMaterials.has(items[0].id)).toBe(true);
});

it("applies the same target limit and skips negative rates and unknown items", () => {
  const valid = items.slice(0, MAX_TARGETS + 1).map(({ id }) => ({ itemId: id, rate: 2 }));
  const targets = [{ itemId: "unknown", rate: 3 }, { itemId, rate: -1 }, ...valid];
  const hash = new URLSearchParams({ t: targets.map(t => t.itemId + ":" + t.rate).join(",") });
  const file = decodePlanFile({ ...legacy, targets, manualRawMaterials: [], recipeOverrides: {} });
  expect(file.targets).toEqual(valid.slice(0, MAX_TARGETS));
  expect(decodePlanHash(hash.toString())).toEqual(file);
});
