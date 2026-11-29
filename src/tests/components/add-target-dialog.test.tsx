// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import AddTargetDialogGrid from "@/components/panels/AddTargetDialogGrid";
import { ItemId as I } from "@/types/constants";
import type { Item, ItemId } from "@/types";
import { items, MAX_TARGETS } from "@/data";

vi.mock("@/lib/i18n-helpers", () => ({ getItemName: (item: Item) => item.id }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const copper = I.ITEM_COPPER_MING;
const iron = I.ITEM_IRON_ORE;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function openPicker(existingTargetIds: ItemId[] = []) {
  const submit = vi.fn();
  await act(() => root.render(<AddTargetDialogGrid open onOpenChange={() => {}}
    items={[{ id: copper, tier: 1 }, { id: iron, tier: 1 }]} existingTargetIds={existingTargetIds}
    regionRawMaterials={new Set()} producibleRawTargetIds={new Set()}
    lockedItems={[]} metastorageOnlyIds={new Set()} metastorageUnlockableIds={new Set()}
    onBatchAddTargets={submit} onLockedItemClick={() => {}} />));
  return submit;
}

async function clickTile(itemId: string, twice = false) {
  const tile = document.querySelector<HTMLButtonElement>(`button[title="${itemId}"]`)!;
  const events = twice ? [["click", 1], ["click", 2], ["dblclick", 2]] as const : [["click", 1]] as const;
  for (const [type, detail] of events) {
    await act(() => { tile.dispatchEvent(new MouseEvent(type, { bubbles: true, detail })); });
  }
}

test("double-clicking a second item submits both staged targets once", async () => {
  const submit = await openPicker();
  await clickTile(copper);
  await clickTile(iron, true);
  expect(submit).toHaveBeenCalledExactlyOnceWith([{ itemId: copper, rate: 6 }, { itemId: iron, rate: 6 }]);
});

test("double-clicking a staged item preserves its edited rate and queue position", async () => {
  const submit = await openPicker();
  await clickTile(copper);
  await clickTile(iron);
  const rate = document.querySelector<HTMLInputElement>('.pill-enter input[type="number"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rate, "17");
    rate.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickTile(copper, true);
  expect(submit).toHaveBeenCalledExactlyOnceWith([{ itemId: copper, rate: 17 }, { itemId: iron, rate: 6 }]);
});

test("a double-click can confirm the last open slot without adding the item twice", async () => {
  const existing = items.filter(item => item.id !== copper && item.id !== iron)
    .slice(0, MAX_TARGETS - 1).map(item => item.id);
  const submit = await openPicker(existing);
  await clickTile(iron, true);
  expect(submit).toHaveBeenCalledExactlyOnceWith([{ itemId: iron, rate: 6 }]);
});
