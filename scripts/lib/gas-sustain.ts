/**
 * Compute the 1.4 gas-sustain model — the out-of-band item drains that
 * keep transmuters and vaporizers running — from the upstream dump.
 *
 * Sources:
 *   - FactoryTransmuterTable.json — per-transmuter catalyst fuel:
 *     `consumeItem` at `consumeRate` items/min per building at 100%
 *     duty. One unit buys `60 / consumeRate` seconds of working time
 *     (verified in-game 1.4: an under-supplied transmuter duty-cycles
 *     instead of deactivating), so consumption is proportional to
 *     load. The activation port consumes eagerly (anything arriving is
 *     burned, wasted while idle, clamped at `consumeRateUpperLimit`);
 *     the proportional model assumes the intake is throttled to the
 *     duty rate with a Pipe Control Port — the clamp and unthrottled
 *     waste are deliberately not modeled.
 *   - FactoryVaporizerTable.json — vaporizer env groups: each `genEnv`
 *     environment is produced by burning `consumeItem` at `consumeRate`
 *     items/min per vaporizer. Same fuel mechanic as the transmuter
 *     catalyst, but modeled ALWAYS-ON: the shared aura must be up
 *     during the union of the covered machines' (up to
 *     machines-per-vaporizer) working windows, and their duty cycles
 *     cannot be synchronized in practice, so the union ≈ 100%. Aura =
 *     `rangeExtend` cells beyond the 3×3 footprint (5 → 13×13);
 *     buildings must sit fully inside — the calculator models coverage
 *     as a machines-per-vaporizer ratio (plan option), not spatially.
 *
 * Modeling rules:
 *   - Transmuter catalyst rides as `facilitySustainDrains` — the
 *     calculator folds `rate × craftingTime / 60` into each transmuter
 *     recipe's inputs at graph-build time, so each recipe is charged
 *     proportionally to its fractional facility count. Auto-generated
 *     `recipes.ts` stays faithful to the game data.
 *   - Vaporizer env = synthetic zero-output recipe per env
 *     (`vaporize_<gasItemId>`, craftingTime 60 s, input `consumeRate`)
 *     on the `vaporizer_1` facility — same shape as the Thermal Bank
 *     `burn_*` recipes. Not part of the main recipe roster; the
 *     calculator injects them at min-run level when env-gated recipes
 *     (`Recipe.gasEnv`) are active.
 */
import { readJson } from "./io";
import { tablePath } from "./paths";

// ── Raw shapes (subset) ──────────────────────────────────────────────────────

interface RawTransmuter {
  id: string;
  consumeBindings: number;
  consumeItem: string;
  consumeRate: number;
  consumeRateUpperLimit: number;
}

interface RawVaporizerGroup {
  consumeItem: string;
  consumeRate: number;
  consumeRateUpperLimit: number;
  genEnv: number;
}

interface RawVaporizer {
  id: string;
  groups: RawVaporizerGroup[];
  rangeExtend?: { x: number; y: number; z: number };
}

// ── Model ────────────────────────────────────────────────────────────────────

export interface SustainDrainModel {
  facilityId: string;
  itemId: string;
  /** Items/min per building at 100% duty (fuel: 1 unit = 60/rate s of work). */
  ratePerMinute: number;
}

export interface VaporizerEnvModel {
  /** Upstream env id (`FactoryMachineCraftTable.gasEnv` joins on this). */
  env: number;
  /** Synthetic recipe id (`vaporize_<gasItemId>`). */
  recipeId: string;
  gasItemId: string;
  /** Items/min per vaporizer, always-on while the aura is active. */
  ratePerMinute: number;
}

export interface GasSustainModel {
  drains: SustainDrainModel[];
  vaporizerFacilityId: string;
  envs: VaporizerEnvModel[];
  ids: {
    facilityIds: string[];
    recipeIds: string[];
    itemIds: string[];
  };
}

/**
 * Compute the gas-sustain model from the dump. Deterministic; reads
 * only. Callers should run `paths.ensureDataDir(...)` first. Throws on
 * shape drift (no transmuters / no vaporizer groups) so a silent
 * upstream rename can't produce an empty model.
 */
export function computeGasSustain(): GasSustainModel {
  const transmuters = readJson<Record<string, RawTransmuter>>(
    tablePath("FactoryTransmuterTable"),
  );
  const vaporizers = readJson<Record<string, RawVaporizer>>(
    tablePath("FactoryVaporizerTable"),
  );

  const drains: SustainDrainModel[] = [];
  for (const t of Object.values(transmuters)) {
    if (!t.consumeItem || !(t.consumeRate > 0)) {
      throw new Error(
        `[gas-sustain] FactoryTransmuterTable.${t.id}: missing/invalid ` +
          `consumeItem/consumeRate — schema drift?`,
      );
    }
    drains.push({
      facilityId: t.id,
      itemId: t.consumeItem,
      ratePerMinute: t.consumeRate,
    });
  }
  drains.sort((a, b) => a.facilityId.localeCompare(b.facilityId, "en-US"));
  if (drains.length === 0) {
    throw new Error("[gas-sustain] FactoryTransmuterTable yielded no drains");
  }

  const vaporizerIds = Object.keys(vaporizers);
  if (vaporizerIds.length !== 1) {
    throw new Error(
      `[gas-sustain] expected exactly 1 vaporizer, got ` +
        `[${vaporizerIds.join(", ")}] — extend the model for multiple tiers`,
    );
  }
  const vaporizer = vaporizers[vaporizerIds[0]];
  const envs: VaporizerEnvModel[] = [];
  for (const g of vaporizer.groups ?? []) {
    if (!g.consumeItem || !(g.consumeRate > 0) || !(g.genEnv > 0)) {
      throw new Error(
        `[gas-sustain] FactoryVaporizerTable.${vaporizer.id}: bad group ` +
          `${JSON.stringify(g)} — schema drift?`,
      );
    }
    envs.push({
      env: g.genEnv,
      recipeId: `vaporize_${g.consumeItem}`,
      gasItemId: g.consumeItem,
      ratePerMinute: g.consumeRate,
    });
  }
  envs.sort((a, b) => a.env - b.env);
  if (envs.length === 0) {
    throw new Error("[gas-sustain] FactoryVaporizerTable yielded no envs");
  }
  const dupEnvs = new Set<number>();
  for (const e of envs) {
    if (dupEnvs.has(e.env)) {
      throw new Error(`[gas-sustain] duplicate env id ${e.env}`);
    }
    dupEnvs.add(e.env);
  }

  return {
    drains,
    vaporizerFacilityId: vaporizer.id,
    envs,
    ids: {
      facilityIds: [vaporizer.id],
      recipeIds: envs.map((e) => e.recipeId),
      itemIds: [
        ...new Set([
          ...drains.map((d) => d.itemId),
          ...envs.map((e) => e.gasItemId),
        ]),
      ],
    },
  };
}
