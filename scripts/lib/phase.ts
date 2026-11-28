/**
 * Shared item phase-type helper (1.4+).
 *
 * `FactoryItemTable.json` stamps every factory item with a `phaseType`:
 *   1 = solid, 2 = liquid, 4 = gas (bitmask-style values; 3 unobserved).
 * This is the authoritative source for the pipe-vs-belt split — the
 * historical `/^item_(liquid|fluid)_/` id regex predates it and misses
 * the 1.4 `item_gas_*` family (which also travels through pipes).
 *
 * Consumers:
 *   - `extract-items.ts`      — `isLiquid` / `isGas` item flags
 *   - `extract-facilities.ts` — pipe-slot counting for buffer splits
 */
import { readJson } from "./io";
import { tablePath } from "./paths";

export const PHASE_SOLID = 1;
export const PHASE_LIQUID = 2;
export const PHASE_GAS = 4;

interface RawFactoryItemPhase {
  phaseType?: number;
}

let cached: Map<string, number> | null = null;

/** `itemId → phaseType` from `FactoryItemTable.json` (memoised). */
export function getPhaseMap(): Map<string, number> {
  if (cached) return cached;
  const table = readJson<Record<string, RawFactoryItemPhase>>(
    tablePath("FactoryItemTable"),
  );
  cached = new Map();
  for (const [id, e] of Object.entries(table)) {
    if (typeof e?.phaseType === "number") cached.set(id, e.phaseType);
  }
  return cached;
}

/**
 * True when the item travels through pipes (liquid OR gas). Items
 * missing from `FactoryItemTable` (none observed) fall back to the
 * legacy id-prefix heuristic.
 */
export function isPipedItem(id: string): boolean {
  const phase = getPhaseMap().get(id);
  if (phase !== undefined) {
    return phase === PHASE_LIQUID || phase === PHASE_GAS;
  }
  return /^item_(liquid|fluid)_/.test(id);
}
