import { items, recipes, MAX_TARGETS } from "@/data";
import type { ItemId, RecipeId } from "@/types";
import type { ProductionTarget } from "@/components/panels/TargetItemsGrid";
import { DEFAULT_MACHINES_PER_VAPORIZER } from "./sustain-constants";

export interface SavedPlan {
  version: string;
  /** `locked` is optional/additive: legacy saves omit it (= unlocked). */
  targets: { itemId: string; rate: number; locked?: boolean }[];
  recipeOverrides: Record<string, string>;
  manualRawMaterials: string[];
  ceilMode: boolean;
  /**
   * Optional. When absent (legacy saves predating bin-fusion), the
   * loader defaults to `true` (bin-fusion on) — matching the
   * `parseHash` default.
   */
  binFusion?: boolean;
  /**
   * Optional. Self-sustaining power (Thermal Bank battery burning).
   * When absent (legacy saves), defaults to `false` — matching the
   * `parseHash` default.
   */
  powerSustain?: boolean;
  /**
   * Optional. Gas-environment coverage ratio (1.4): how many env-gated
   * machines one Gas Dispersing Unit's 13×13 aura covers. When absent,
   * defaults to `DEFAULT_MACHINES_PER_VAPORIZER` — matching the
   * `parseHash` default.
   */
  machinesPerVaporizer?: number;
}

interface PlanDraft {
  targets: ProductionTarget[];
  recipeOverrides: Map<ItemId, RecipeId>;
  manualRawMaterials: Set<ItemId>;
  ceilMode: boolean;
  binFusion: boolean;
  powerSustain: boolean;
  machinesPerVaporizer: number;
}

/** Sanitize an `mpv` value: integer in [1, 16], else the default. */
export function sanitizeMachinesPerVaporizer(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MACHINES_PER_VAPORIZER;
  const int = Math.round(value);
  return int >= 1 && int <= 16 ? int : DEFAULT_MACHINES_PER_VAPORIZER;
}


const itemIds = new Set<string>(items.map(item => item.id));
const recipeIds = new Set<string>(recipes.map(recipe => recipe.id));
const isItem = (value: unknown): value is ItemId => typeof value === "string" && itemIds.has(value);
const isRecipe = (value: unknown): value is RecipeId => typeof value === "string" && recipeIds.has(value);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeDraft(data: Omit<SavedPlan, "version">): PlanDraft {
  const targets: ProductionTarget[] = [];
  const seen = new Set<ItemId>();
  for (const { itemId, rate, locked } of data.targets) {
    if (!isItem(itemId) || !Number.isFinite(rate) || rate < 0 || seen.has(itemId)) continue;
    seen.add(itemId);
    targets.push(locked ? { itemId, rate, locked } : { itemId, rate });
    if (targets.length >= MAX_TARGETS) break;
  }
  const recipeOverrides = new Map<ItemId, RecipeId>();
  for (const [item, recipe] of Object.entries(data.recipeOverrides)) {
    if (isItem(item) && isRecipe(recipe)) recipeOverrides.set(item, recipe);
  }
  return {
    targets, recipeOverrides, manualRawMaterials: new Set(data.manualRawMaterials.filter(isItem)),
    ceilMode: data.ceilMode, binFusion: data.binFusion ?? true, powerSustain: data.powerSustain ?? false,
    machinesPerVaporizer: sanitizeMachinesPerVaporizer(data.machinesPerVaporizer ?? DEFAULT_MACHINES_PER_VAPORIZER),
  };
}

export function decodePlanFile(data: unknown): PlanDraft {
  if (!record(data) || data.version !== "1" || !Array.isArray(data.targets) ||
      !record(data.recipeOverrides) || !Array.isArray(data.manualRawMaterials) ||
      typeof data.ceilMode !== "boolean" ||
      !data.targets.every(t => record(t) && typeof t.itemId === "string" && typeof t.rate === "number" &&
        (t.locked === undefined || typeof t.locked === "boolean")) ||
      !Object.values(data.recipeOverrides).every(v => typeof v === "string") ||
      !data.manualRawMaterials.every(v => typeof v === "string") ||
      ![data.binFusion, data.powerSustain].every(v => v === undefined || typeof v === "boolean") ||
      (data.machinesPerVaporizer !== undefined && typeof data.machinesPerVaporizer !== "number")) {
    throw new Error("Invalid production plan");
  }
  return normalizeDraft(data as unknown as SavedPlan);
}

export function decodePlanHash(hash: string): PlanDraft {
  const params = new URLSearchParams(hash);
  const pairs = (key: string) => (params.get(key) ?? "").split(",").map(entry => entry.split(":"));
  return normalizeDraft({
    targets: pairs("t").map(([itemId, value = ""]) => ({
      itemId, rate: parseFloat(value), locked: value.endsWith("l"),
    })),
    recipeOverrides: Object.fromEntries(pairs("r")),
    manualRawMaterials: (params.get("m") ?? "").split(","),
    ceilMode: params.get("c") === "1", binFusion: params.get("bf") !== "0",
    powerSustain: params.get("ps") === "1", machinesPerVaporizer: parseFloat(params.get("mpv") ?? ""),
  });
}

export function serializeHash(
  targets: ProductionTarget[],
  recipeOverrides: Map<ItemId, RecipeId>,
  manualRawMaterials: Set<ItemId>,
  ceilMode: boolean,
  binFusion: boolean,
  powerSustain: boolean,
  machinesPerVaporizer: number,
): string {
  const params = new URLSearchParams();

  if (targets.length > 0) {
    params.set(
      "t",
      targets
        .map((t) => `${t.itemId}:${t.rate}${t.locked ? "l" : ""}`)
        .join(","),
    );
  }

  if (recipeOverrides.size > 0) {
    params.set(
      "r",
      Array.from(recipeOverrides.entries())
        .map(([itemId, recipeId]) => `${itemId}:${recipeId}`)
        .join(","),
    );
  }

  if (manualRawMaterials.size > 0) {
    params.set("m", Array.from(manualRawMaterials).join(","));
  }

  if (ceilMode) {
    params.set("c", "1");
  }

  // Only emit `bf=0` when the user disabled bin-fusion. The default
  // (on) keeps the hash short.
  if (!binFusion) {
    params.set("bf", "0");
  }

  // Only emit `ps=1` when self-sustaining power is enabled (default off).
  if (powerSustain) {
    params.set("ps", "1");
  }

  // Only emit `mpv=N` when the gas-env coverage ratio differs from the
  // default. The default keeps the hash short.
  if (machinesPerVaporizer !== DEFAULT_MACHINES_PER_VAPORIZER) {
    params.set("mpv", String(machinesPerVaporizer));
  }

  return params.toString();
}


