/**
 * Generate the region-subsystem data + names from the upstream game dump.
 *
 * Writes:
 *   - src/data/region-subsystems.ts  (regionFacilities, regionRecipes,
 *     regionFacilityVariants, regionStructures — the whole sewage trio)
 *   - public/locales/<lang>/structure.json  (per-locale structure + node names)
 *
 * The model is computed by `scripts/lib/region-subsystems.ts` (shape-driven
 * discovery of `Factory<Sub>PlantStoreTable` subsystems). `extract-ids`
 * consumes the same computation to generate `RegionStructureId` + the
 * subsystem facility/recipe ids.
 *
 * Run: `pnpm run extract:structures`
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { idToEnumKey } from "./lib/codegen";
import { toLF, writeStable } from "./lib/io";
import { LANG_MAP, loadI18nTable } from "./lib/locales";
import {
  computeRegionSubsystems,
  type Buffers as _Buffers,
  type RegionSubsystems,
  type SubFacility,
  type SubRecipe,
  type SubRecipeItem,
  type SubStructure,
} from "./lib/region-subsystems";
import { ensureDataDir, REPO_ROOT } from "./lib/paths";

const SCRIPT_TAG = "extract-structures";
const OUT_PATH = path.join(REPO_ROOT, "src", "data", "region-subsystems.ts");

// ── data-file formatters ─────────────────────────────────────────────────────

type Buffers = _Buffers;

function fmtBuffers(b: Buffers): string {
  const arr = (xs: { ports: number }[]) =>
    xs.length === 0 ? "[]" : `[${xs.map((x) => `{ ports: ${x.ports} }`).join(", ")}]`;
  return `{ belt: ${arr(b.belt)}, pipe: ${arr(b.pipe)} }`;
}

/** Domain id → `DomainId.DOMAIN_X` enum reference. */
function fmtDomain(domainId: string): string {
  return `DomainId.${idToEnumKey(domainId)}`;
}

function fmtFacility(f: SubFacility): string {
  return [
    "  {",
    `    id: FacilityId.${idToEnumKey(f.id)},`,
    `    tier: ${f.tier},`,
    `    category: ${f.category},`,
    `    powerConsumption: ${f.powerConsumption},`,
    `    footprint: { width: ${f.footprint.width}, depth: ${f.footprint.depth} },`,
    `    buffersIn: ${fmtBuffers(f.buffersIn)},`,
    `    buffersOut: ${fmtBuffers(f.buffersOut)},`,
    `    domains: [${f.domains.map(fmtDomain).join(", ")}],`,
    "  }",
  ].join("\n");
}

function fmtItems(items: SubRecipeItem[]): string {
  if (items.length === 0) return "[]";
  return `[${items
    .map((i) => `{ itemId: ItemId.${idToEnumKey(i.itemId)}, amount: ${i.amount} }`)
    .join(", ")}]`;
}

function fmtRecipe(r: SubRecipe): string {
  return [
    "  {",
    `    id: RecipeId.${idToEnumKey(r.id)},`,
    `    inputs: ${fmtItems(r.inputs)},`,
    `    outputs: ${fmtItems(r.outputs)},`,
    `    facilityId: FacilityId.${idToEnumKey(r.facilityId)},`,
    `    craftingTime: ${r.craftingTime},`,
    "  }",
  ].join("\n");
}

function fmtStructure(s: SubStructure, domainConst: string): string {
  const lines = [
    "      {",
    `        id: RegionStructureId.${idToEnumKey(s.id)},`,
    `        domainId: ${domainConst},`,
    `        nodeId: ${JSON.stringify(s.nodeId)},`,
  ];
  if (s.requires) {
    lines.push(
      `        requires: RegionStructureId.${idToEnumKey(s.requires)},`,
    );
  }
  if (s.index !== undefined) lines.push(`        index: ${s.index},`);
  lines.push(`        iconSlug: ${JSON.stringify(s.iconSlug)},`);
  lines.push(
    `        solver: { role: ${JSON.stringify(s.role)}, facilityId: FacilityId.${idToEnumKey(s.facilityId)} },`,
  );
  lines.push("      }");
  return lines.join("\n");
}

function emitDataFile(m: RegionSubsystems): string {
  const header = `// AUTO-GENERATED — do not hand-edit. Run \`pnpm run extract:structures\` to regenerate.
//
// Region subsystems: map-placed structures that wire into the factory but
// aren't roster/AIC buildings, plus the collapsed capped facility and the
// recipe variants they toggle. Derived from the upstream game-data dump.
// Structure display names live in \`public/locales/{lang}/structure.json\`.

import type { Facility, Recipe } from "@/types";
import type { RegionStructure } from "@/types/structures";
import {
  DomainId,
  FacilityId,
  ItemId,
  RecipeId,
  RegionStructureId,
} from "@/types/constants";
import { facilityIconUrl, isMonochromeFacilityIcon } from "@/lib/facility-icons";

`;

  const facBlock =
    `export const regionFacilities: Facility[] = [\n` +
    m.facilities.map(fmtFacility).join(",\n") +
    `,\n];\n\n` +
    `// Icon URLs + the monochrome-glyph flag flow through the shared\n` +
    `// \`facility-icons\` helpers so structure-port glyphs (e.g.\n` +
    `// \`liquid_clean_gate_1\`) get \`invert dark:invert-0\` styling like the\n` +
    `// auto-generated roster facilities do.\n` +
    `regionFacilities.forEach((f) => {\n` +
    `  f.iconUrl = facilityIconUrl(f.id);\n` +
    `  f.iconIsMonochrome = isMonochromeFacilityIcon(f.id);\n` +
    `});\n\n`;

  const recBlock =
    `export const regionRecipes: Recipe[] = [\n` +
    m.recipes.map(fmtRecipe).join(",\n") +
    `,\n];\n\n`;

  const varBlock =
    `export const regionFacilityVariants: ReadonlyMap<\n` +
    `  FacilityId,\n` +
    `  { readonly default: RecipeId; readonly toggled: RecipeId }\n` +
    `> = new Map([\n` +
    m.variants
      .map(
        (v) =>
          `  [\n    FacilityId.${idToEnumKey(v.facilityId)},\n    {\n      default: RecipeId.${idToEnumKey(v.default)},\n      toggled: RecipeId.${idToEnumKey(v.toggled)},\n    },\n  ],`,
      )
      .join("\n") +
    `\n]);\n\n`;

  // Group structures by domain; each key + each structure's domainId is a
  // `DomainId.DOMAIN_X` reference.
  const byDomain = new Map<string, SubStructure[]>();
  for (const s of m.structures) {
    const list = byDomain.get(s.domainId) ?? [];
    list.push(s);
    byDomain.set(s.domainId, list);
  }
  const structEntries = [...byDomain.entries()]
    .map(([domainId, list]) => {
      const c = fmtDomain(domainId);
      return (
        `  [\n    ${c},\n    [\n` +
        list.map((s) => fmtStructure(s, c)).join(",\n") +
        `,\n    ],\n  ],`
      );
    })
    .join("\n");
  const structBlock =
    `export const regionStructures: ReadonlyMap<\n  DomainId,\n  readonly RegionStructure[]\n> = new Map([\n${structEntries}\n]);\n`;

  return header + facBlock + recBlock + varBlock + structBlock;
}

// ── locale (structure.json) ──────────────────────────────────────────────────

interface StructureBundle {
  structures: Record<string, string>;
  nodes: Record<string, string>;
}

function buildBundle(
  m: RegionSubsystems,
  i18n: Record<string, string>,
): StructureBundle {
  const structures: Record<string, string> = {};
  for (const s of m.structures) {
    const name = s.nameHashId ? i18n[s.nameHashId] : undefined;
    if (typeof name === "string" && name.length > 0) structures[s.id] = name;
  }
  const nodes: Record<string, string> = {};
  for (const [nodeId, hash] of m.nodeNameHashById) {
    const name = hash ? i18n[hash] : undefined;
    if (typeof name === "string" && name.length > 0) nodes[nodeId] = name;
  }
  return { structures, nodes };
}

function sortRecord(r: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(r).sort()) out[k] = r[k];
  return out;
}

// ── main ─────────────────────────────────────────────────────────────────────

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  console.log(`[${SCRIPT_TAG}] Computing region subsystems…`);
  const m = computeRegionSubsystems();

  // 1. Data file.
  writeStable(OUT_PATH, toLF(emitDataFile(m)));

  // 2. Per-locale structure.json.
  let bundles = 0;
  for (const [appLang, gameLang] of Object.entries(LANG_MAP)) {
    const i18n = loadI18nTable(gameLang);
    if (!i18n) {
      console.warn(`[${SCRIPT_TAG}] Missing I18n for ${appLang}; skipping`);
      continue;
    }
    const b = buildBundle(m, i18n);
    const outDir = path.join(REPO_ROOT, "public", "locales", appLang);
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, "structure.json");
    const text =
      JSON.stringify(
        { structures: sortRecord(b.structures), nodes: sortRecord(b.nodes) },
        null,
        2,
      ) + "\n";
    fs.writeFileSync(outPath, toLF(text), "utf-8");
    bundles++;
  }

  console.log(`[${SCRIPT_TAG}] Wrote ${path.relative(REPO_ROOT, OUT_PATH)}`);
  console.log(`  structures: ${m.structures.length}`);
  console.log(`  facilities: ${m.facilities.length}`);
  console.log(`  recipes:    ${m.recipes.length}`);
  console.log(`  variants:   ${m.variants.length}`);
  console.log(`  structure.json locales: ${bundles}`);
}
