/**
 * Compute the Thermal Bank power-generation model — the `power_station_1`
 * facility plus one synthetic zero-output "burn" recipe per battery fuel —
 * from the upstream game-data dump.
 *
 * Sources:
 *   - FactoryPowerStationTable.json — the station roster (`power_station_1`
 *     only in 1.x) with `msPerRound` (1 round = 1000 ms).
 *   - FactoryFuelItemTable.json — per-fuel `powerProvide` (power output
 *     while burning) and `progressRound` (burn duration in rounds).
 *     Burn duration in seconds = progressRound × msPerRound / 1000.
 *   - FactoryBuildingTable.json — the station building (footprint, ports,
 *     powerConsume, name hash).
 *   - FactoryBuildingItemReverseTable + ItemTable — tier (rarity) via the
 *     station's port item.
 *
 * Modeling rules:
 *   - **Batteries only** (`item_proc_battery_*`). The dump also lists
 *     `item_originium_ore` as a valid fuel (50 power / 8 s), but its power
 *     density is so low that ore-fired plans need dozens of Thermal Banks —
 *     an overwhelming space cost the calculator doesn't model. Product
 *     decision: never suggest ore burning.
 *   - Burn recipe = `{ inputs: [{ fuel, 1 }], outputs: [], craftingTime:
 *     burnSeconds }` on the station facility. Steady-state consumption is
 *     `60 / burnSeconds` fuel/min per bank (1.5/min for 40 s batteries);
 *     a fractional facility count is a duty cycle, matching the
 *     calculator's conventions everywhere.
 *   - `powerGeneration` (the fuel's `powerProvide`) rides out-of-band on
 *     the fuel entry — NOT as a Facility/Recipe field — so the
 *     auto-generated rosters stay untouched.
 *   - Recipe id = `burn_<fuelItemId>` (synthetic; no upstream id exists).
 */
import { readJson, readJsonWithHashIdsAsStrings } from "./io";
import { tablePath } from "./paths";

// ── Raw shapes (subset) ──────────────────────────────────────────────────────

interface RawPowerStation {
  id: string;
  msPerRound: number;
  powerProvide: number;
}
interface RawFuelItem {
  id: string;
  fuelEnergy: number;
  powerProvide: number;
  progressRound: number;
}
interface RawPort {
  isPipe: boolean;
}
interface RawBuilding {
  type?: number;
  powerConsume?: number;
  inputPorts?: RawPort[];
  outputPorts?: RawPort[];
  name?: { id: string };
  range?: { width?: number; depth?: number };
}
interface RawReverse {
  buildingId: string;
  itemId: string;
}
interface RawItem {
  rarity?: number;
  name?: { id: string };
}

// ── Output model ─────────────────────────────────────────────────────────────

export interface Buffers {
  belt: { ports: number }[];
  pipe: { ports: number }[];
}

export interface PowerFacility {
  id: string;
  tier: number;
  category: number;
  powerConsumption: number;
  footprint: { width: number; depth: number };
  buffersIn: Buffers;
  buffersOut: Buffers;
  domains: string[];
  /** Name-hash handle of the station building (for per-locale name). */
  nameHashId: string | null;
}

export interface PowerFuelModel {
  recipeId: string;
  fuelItemId: string;
  /** Power output while a bank burns this fuel. */
  powerGeneration: number;
  /** Burn duration per unit, in seconds (= recipe craftingTime). */
  burnSeconds: number;
  /** Name-hash handle of the fuel item (for per-locale recipe names). */
  fuelNameHashId: string | null;
}

export interface PowerStationModel {
  facility: PowerFacility;
  fuels: PowerFuelModel[];
  ids: {
    facilityIds: string[];
    recipeIds: string[];
    itemIds: string[];
  };
}

/** Fuels the calculator is allowed to burn (see header — batteries only). */
const FUEL_ID_PATTERN = /^item_proc_battery_/;

/** Aggregate all ports of each kind into one buffer (passthrough synth). */
function buffersFromPorts(ports: RawPort[] | undefined): Buffers {
  const belt = (ports ?? []).filter((p) => !p.isPipe).length;
  const pipe = (ports ?? []).filter((p) => p.isPipe).length;
  return {
    belt: belt ? [{ ports: belt }] : [],
    pipe: pipe ? [{ ports: pipe }] : [],
  };
}

/**
 * Compute the Thermal Bank model from the dump. Deterministic; reads
 * only (no writes). Callers should run `paths.ensureDataDir(...)` first.
 * Throws if the dump shape drifts (no station / no battery fuels).
 */
export function computePowerStation(): PowerStationModel {
  const stations = readJson<Record<string, RawPowerStation>>(
    tablePath("FactoryPowerStationTable"),
  );
  const fuelTable = readJson<Record<string, RawFuelItem>>(
    tablePath("FactoryFuelItemTable"),
  );
  const buildings = readJsonWithHashIdsAsStrings<Record<string, RawBuilding>>(
    tablePath("FactoryBuildingTable"),
  );
  const reverse = readJson<Record<string, RawReverse>>(
    tablePath("FactoryBuildingItemReverseTable"),
  );
  const itemTable = readJsonWithHashIdsAsStrings<Record<string, RawItem>>(
    tablePath("ItemTable"),
  );

  const station = Object.values(stations)[0];
  if (!station) {
    throw new Error("power-station: FactoryPowerStationTable is empty");
  }
  if (Object.values(stations).length > 1) {
    // 1.x has exactly one station; a second one needs a modeling decision
    // (which station burns which fuel?) rather than a silent pick.
    throw new Error(
      "power-station: multiple power stations in dump — model needs revisiting",
    );
  }

  const building = buildings[station.id];
  if (!building) {
    throw new Error(`power-station: building ${station.id} missing from FactoryBuildingTable`);
  }

  const reverseItemId = reverse[station.id]?.itemId;
  const tier = (reverseItemId && itemTable[reverseItemId]?.rarity) || 1;

  const facility: PowerFacility = {
    id: station.id,
    tier,
    category: building.type ?? 0,
    powerConsumption: building.powerConsume ?? 0,
    footprint: {
      width: building.range?.width ?? 0,
      depth: building.range?.depth ?? 0,
    },
    buffersIn: buffersFromPorts(building.inputPorts),
    buffersOut: buffersFromPorts(building.outputPorts),
    // placeDomains is empty upstream (placeable everywhere) — keep [].
    domains: [],
    nameHashId: building.name?.id ?? null,
  };

  const fuels: PowerFuelModel[] = [];
  for (const fuel of Object.values(fuelTable)) {
    if (!FUEL_ID_PATTERN.test(fuel.id)) continue; // batteries only (see header)
    if (!(fuel.powerProvide > 0) || !(fuel.progressRound > 0)) {
      throw new Error(
        `power-station: fuel ${fuel.id} has non-positive powerProvide/progressRound`,
      );
    }
    fuels.push({
      recipeId: `burn_${fuel.id}`,
      fuelItemId: fuel.id,
      powerGeneration: fuel.powerProvide,
      burnSeconds: (fuel.progressRound * station.msPerRound) / 1000,
      fuelNameHashId: itemTable[fuel.id]?.name?.id ?? null,
    });
  }
  if (fuels.length === 0) {
    throw new Error("power-station: no battery fuels found in FactoryFuelItemTable");
  }
  fuels.sort((a, b) => a.fuelItemId.localeCompare(b.fuelItemId, "en-US"));

  return {
    facility,
    fuels,
    ids: {
      facilityIds: [facility.id],
      recipeIds: fuels.map((f) => f.recipeId),
      itemIds: fuels.map((f) => f.fuelItemId),
    },
  };
}
