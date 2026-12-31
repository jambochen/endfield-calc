// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import GraphSearchPanel from "@/components/flow/GraphSearchPanel";

const setCenter = vi.hoisted(() => vi.fn());
vi.mock("@xyflow/react", () => ({
  Panel: ({ children }: { children: ReactNode }) => children,
  useReactFlow: () => ({ setCenter, getZoom: () => 0.5 }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/production/recipe-cells", () => ({ ItemIcon: () => null }));
vi.mock("@/lib/i18n-helpers", () => ({ getItemName: (item: { name: string }) => item.name }));

const nodes = Array.from({ length: 10 }, (_, i) => ({
  id: String(i),
  type: "targetSink",
  position: { x: i * 300, y: 10 },
  width: 200,
  height: 100,
  data: { item: { name: `Carbon ${i}` } },
}));
const select = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let input: HTMLInputElement;

async function search(query: string) {
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(key: string) {
  await act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(() => root.render(<GraphSearchPanel nodes={nodes} onSelectResult={select} />));
  input = host.querySelector("input")!;
  input.focus();
  await search("Carbon");
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("selecting a building keeps the query and steps past the first eight matches", async () => {
  const eighth = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Carbon 7"))!;
  await act(() => eighth.click());
  expect(input.value).toBe("Carbon");
  expect(select).toHaveBeenLastCalledWith("7");
  expect(host.textContent).toContain("8/10");
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="tree.searchNext"]')!.click());
  expect(select).toHaveBeenLastCalledWith("8");
  expect(setCenter).toHaveBeenLastCalledWith(2500, 60, { zoom: 0.8, duration: 400 });
  expect(host.querySelector('[aria-current="true"]')?.textContent).toContain("Carbon 8");
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="tree.searchPrevious"]')!.click());
  expect(select).toHaveBeenLastCalledWith("7");
});

test("keyboard navigation wraps, resets on edits and clears on Escape", async () => {
  await press("Enter");
  expect(select).toHaveBeenLastCalledWith("0");
  await press("ArrowUp");
  expect(select).toHaveBeenLastCalledWith("9");
  await press("ArrowDown");
  expect(select).toHaveBeenLastCalledWith("0");
  await search("Carbon 4");
  await press("Enter");
  expect(select).toHaveBeenLastCalledWith("4");
  await search("Missing");
  await press("Enter");
  expect(select).toHaveBeenCalledTimes(4);
  await press("Escape");
  expect(input.value).toBe("");
  expect(document.activeElement).not.toBe(input);
});
