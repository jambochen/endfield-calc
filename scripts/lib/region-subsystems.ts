/**
 * Compute the "region subsystem" model — map-placed structures that wire
 * into the factory but aren't roster/AIC buildings — from the upstream
 * game-data dump.
 *
 * **Shape-driven discovery** (not hardcoded to sewage): any table named
 * `Factory<Sub>PlantStoreTable.json` whose entries carry a `levelList`
 * with `isImportLevel` + `domainId` is a subsystem. Its inlet/outlet
 * buildings come from the sibling `Factory<Sub>ImportTable` /
 * `Factory<Sub>ExportTable`. Today the only such subsystem is
 * `FactorySewageTreat*` (the Wuling Purification Node); a future
 * same-shape subsystem is picked up automatically.
 *
 * From each node we derive the full calc trio:
 *   - **structures** (the opt-in chain) — id/domain/chain/index/role/icon/name,
 *   - **facility** (the collapsed capped building) — the inlet building,
 *     with the outlet's output port folded in,
 *   - **recipes** (disposal + byproduct variants) + the variant toggle.
 *
 * Three modeling rules encode what no game field expresses (see the
 * design notes in each section):
 *   R1 collapse: inlet building + N import levels → one capped facility.
 *   R2 fold:     outlet building → a `recipeToggle` recipe variant on the
 *                inlet facility; its output port joins the facility.
 *   R3 fit:      `craftingTime = countCost × msPerRound/1000`, integer
 *                amounts (avoids the codebase's forbidden fractions).
 */
import * as fs from "node:fs";

import { readJson, readJsonWithHashIdsAsStrings } from "./io";
import { tablePath, TABLE_DIR } from "./paths";

// ── Raw shapes (subset) ──────────────────────────────────────────────────────

interface RawPlantLevel {
  action: number;
  actionParams: string[];
  isImportLevel: boolean;
  level: number;
}
interface RawPlantNode {
  id: string;
  domainId: string;
  levelId: string;
  levelList: RawPlantLevel[];
  name?: { id: string };
}
interface RawPort {
  isPipe: boolean;
  isOutput?: number;
}
interface RawBuilding {
  type?: number;
  powerConsume?: number;
  iconOnPanel?: string;
  inputPorts?: RawPort[];
  outputPorts?: RawPort[];
  name?: { id: string };
  range?: { width?: number; depth?: number };
}
interface RawImport {
  id: string;
  liquidable: string[];
  msPerRound: number;
}
interface RawExport {
  id: string;
  countCost: number;
  countProduce: number;
  productItemId: string;
  liquidable: string[];
}

// ── Output model ─────────────────────────────────────────────────────────────

export interface Buffer {
  ports: number;
}
export interface Buffers {
  belt: Buffer[];
  pipe: Buffer[];
}

export type StructureRole = "instance" | "recipeToggle";

export interface SubStructure {
  id: string;
  domainId: string;
  nodeId: string;
  requires?: string;
  index?: number;
  iconSlug: string;
  role: StructureRole;
  /** The LP facility this structure maps to (the node's inlet building). */
  facilityId: string;
  /** Name-hash handle of the structure's building (for per-locale name). */
  nameHashId: string | null;
}

export interface SubFacility {
  id: string;
  tier: number;
  category: number;
  powerConsumption: number;
  /** Build-grid footprint (`range.width` × `range.depth`, in tiles). */
  footprint: { width: number; depth: number };
  buffersIn: Buffers;
  buffersOut: Buffers;
  domains: string[];
}

export interface SubRecipeItem {
  itemId: string;
  amount: number;
}
export interface SubRecipe {
  id: string;
  inputs: SubRecipeItem[];
  outputs: SubRecipeItem[];
  facilityId: string;
  craftingTime: number;
}

export interface SubVariant {
  facilityId: string;
  default: string;
  toggled: string;
}

export interface RegionSubsystems {
  structures: SubStructure[];
  facilities: SubFacility[];
  recipes: SubRecipe[];
  variants: SubVariant[];
  /** nodeId → name-hash handle (the node title, e.g. "Purification Node"). */
  nodeNameHashById: Map<string, string | null>;
  ids: {
    facilityIds: string[];
    recipeIds: string[];
    itemIds: string[];
    structureIds: string[];
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** `icon_port_liquid_clean_gate_1` → `liquid_clean_gate_1`. */
function stripIconPort(iconOnPanel: string | undefined): string {
  if (!iconOnPanel) return "";
  return iconOnPanel.replace(/^icon_port_/, "");
}

/** Aggregate all ports of each kind into one buffer (passthrough synth). */
function buffersFromPorts(ports: RawPort[] | undefined): Buffers {
  const belt = (ports ?? []).filter((p) => !p.isPipe).length;
  const pipe = (ports ?? []).filter((p) => p.isPipe).length;
  return {
    belt: belt ? [{ ports: belt }] : [],
    pipe: pipe ? [{ ports: pipe }] : [],
  };
}

/** Discover `Factory<Sub>PlantStoreTable.json` files in the dump. */
function discoverPlantStoreTables(): string[] {
  return fs
    .readdirSync(TABLE_DIR)
    .filter((f) => /^Factory.+PlantStoreTable\.json$/.test(f))
    .map((f) => f.replace(/\.json$/, ""));
}

// ── Core ─────────────────────────────────────────────────────────────────────

/**
 * Compute the region-subsystem model from the dump. Deterministic; reads
 * only (no writes). Callers should run `paths.ensureDataDir(...)` first.
 */
export function computeRegionSubsystems(): RegionSubsystems {
  const buildings = readJsonWithHashIdsAsStrings<Record<string, RawBuilding>>(
    tablePath("FactoryBuildingTable"),
  );

  const structures: SubStructure[] = [];
  const facilities: SubFacility[] = [];
  const recipes: SubRecipe[] = [];
  const variants: SubVariant[] = [];
  const nodeNameHashById = new Map<string, string | null>();
  const itemIds = new Set<string>();

  for (const tableName of discoverPlantStoreTables()) {
    const prefix = tableName.replace(/PlantStoreTable$/, "");
    const plant = readJsonWithHashIdsAsStrings<Record<string, RawPlantNode>>(
      tablePath(tableName),
    );
    const importTbl = readJson<Record<string, RawImport>>(
      tablePath(`${prefix}ImportTable`),
    );
    const exportTbl = readJson<Record<string, RawExport>>(
      tablePath(`${prefix}ExportTable`),
    );
    const inlet = Object.values(importTbl)[0];
    const outlet = Object.values(exportTbl)[0];
    if (!inlet || !outlet) continue;

    const inletBuilding = inlet.id;
    const outletBuilding = outlet.id;

    for (const node of Object.values(plant)) {
      nodeNameHashById.set(node.id, node.name?.id ?? null);

      const sortedLevels = [...node.levelList].sort((a, b) => a.level - b.level);
      let prevId: string | undefined;
      for (const lv of sortedLevels) {
        const isImport = lv.isImportLevel;
        const building = isImport ? inletBuilding : outletBuilding;

        // structure id: import → per-instance actionParams tail
        // (`liquid_clean_gate_1/2/3`); export → the outlet building id
        // (the PlantStore labels the export level `liquid_recycle_1`, but
        // the canonical id is the building/Export-table key).
        const tail = (lv.actionParams[1] ?? "").replace(
          new RegExp(`^${node.levelId}_`),
          "",
        );
        const structureId = isImport ? tail : outletBuilding;

        structures.push({
          id: structureId,
          domainId: node.domainId,
          nodeId: node.id,
          requires: prevId,
          index: isImport ? lv.level : undefined,
          iconSlug: stripIconPort(buildings[building]?.iconOnPanel),
          // R2 fold: both roles map to the inlet facility. Import gates are
          // instances (+1 cap each); the export folds in as a recipeToggle.
          role: isImport ? "instance" : "recipeToggle",
          facilityId: inletBuilding,
          nameHashId: buildings[building]?.name?.id ?? null,
        });
        prevId = structureId;
      }

      // R1 collapse — one capped facility = the inlet building, with the
      // outlet's output port folded in (buffersOut).
      const inB = buildings[inletBuilding];
      const outB = buildings[outletBuilding];
      facilities.push({
        id: inletBuilding,
        // gates carry no reverse-item → no rarity; advisory default.
        tier: 1,
        category: inB?.type ?? 0,
        powerConsumption: inB?.powerConsume ?? 0,
        footprint: {
          width: inB?.range?.width ?? 0,
          depth: inB?.range?.depth ?? 0,
        },
        buffersIn: buffersFromPorts(inB?.inputPorts),
        buffersOut: buffersFromPorts(outB?.outputPorts),
        domains: [node.domainId],
      });

      // R2 + R3 — disposal (import) + byproduct (export) recipe variants.
      const sewage = inlet.liquidable[0];
      const seconds = inlet.msPerRound / 1000;
      const disposalId = `${inletBuilding}_disposal`;
      const byproductId = `${inletBuilding}_byproduct`;
      recipes.push({
        id: disposalId,
        inputs: [{ itemId: sewage, amount: 1 }],
        outputs: [],
        facilityId: inletBuilding,
        craftingTime: seconds,
      });
      recipes.push({
        id: byproductId,
        inputs: [{ itemId: sewage, amount: outlet.countCost }],
        outputs: [{ itemId: outlet.productItemId, amount: outlet.countProduce }],
        facilityId: inletBuilding,
        craftingTime: outlet.countCost * seconds,
      });
      variants.push({
        facilityId: inletBuilding,
        default: disposalId,
        toggled: byproductId,
      });
      itemIds.add(sewage);
      itemIds.add(outlet.productItemId);
    }
  }

  return {
    structures,
    facilities,
    recipes,
    variants,
    nodeNameHashById,
    ids: {
      facilityIds: facilities.map((f) => f.id),
      recipeIds: recipes.map((r) => r.id),
      itemIds: [...itemIds],
      structureIds: structures.map((s) => s.id),
    },
  };
}
