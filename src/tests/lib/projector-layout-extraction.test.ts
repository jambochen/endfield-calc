import { expect, test } from "vitest";
import { matchProjectionLanes } from "../../../scripts/lib/modeled-sets";

test("endpoint lanes match feed, product and capacity group regardless of source order", () => {
  const lane = (feed: string, group: number, amount: number) => ({
    feed: { itemId: feed, amount }, product: { itemId: "copper", amount }, group,
  });
  const center = [lane("ore", 0, 10), lane("powder", 0, 10), lane("ore", 1, 10)];
  const ends = [lane("ore", 1, 3), lane("powder", 0, 4), lane("ore", 0, 5)];
  expect(matchProjectionLanes(center, ends)?.map(pair => pair.endpoint.product.amount)).toEqual([5, 4, 3]);
  expect(matchProjectionLanes(center, [ends[0], ends[0], ends[2]])).toBeUndefined();
});
