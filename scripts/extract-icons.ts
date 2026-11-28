/**
 * Sync item + facility icons from an AnimeStudio sprite export into the
 * repo. STANDALONE — not part of `extract:all` (needs the image export,
 * not the TableCfg dump dir; run it after adding new modeled ids).
 *
 * Sources:
 *   - `$ENDFIELD_DATA_DIR/TableCfg/ItemTable.json` — per-item `iconId`
 *     (authoritative icon mapping; e.g. every `item_gasjar_copper_gas_*`
 *     maps to the shared `item_copper_jar_gas` sprite, exactly like the
 *     67 `item_fbottle_*` items map to `item_copper_bottle_liquid`).
 *   - `$ENDFIELD_IMAGES_DIR` — the AnimeStudio CLI sprite export root
 *     (`…/gameplay/ui/sprites`), containing `itemicon/` and
 *     `factory/buildingimage/`. Export once per patch:
 *
 *       AnimeStudio.CLI.exe "<game>\Endfield_Data\StreamingAssets\VFS" <out>
 *         --game ArknightsEndfield --types Sprite,Texture2D
 *         --group_assets ByContainer
 *
 * Targets (MISSING-ONLY by default — existing icons are never touched,
 * they may be hand-curated; pass `--overwrite` to refresh everything):
 *   - public/images/items/<itemId>.png       (from itemicon/<iconId>.png,
 *     copied verbatim — repo item icons match the export 1:1)
 *   - public/images/facilities/<facId>.png   (from factory/
 *     buildingimage/image_<facId>.png — the COLORED 512px building
 *     render, alpha-trimmed and box-downsampled so the longest side is
 *     126px, matching the historical hand-curated icons. The
 *     buildingpanelicon(big) sprites are white monochrome port glyphs —
 *     those need `MONOCHROME_FACILITY_ICONS` styling and are NOT used.)
 *
 * The modeled id sets are parsed from `src/types/constants.ts`
 * (`ItemId` / `FacilityId`) — run `extract:ids` first so new ids are in
 * the enums. Remember to re-run `extract:item-colors` after this script
 * changes the item icon set.
 *
 * Run: `pnpm run extract:icons [--overwrite]`
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";

import { parseEnumBlock } from "./lib/enum-parse";
import { readJsonWithHashIdsAsStrings } from "./lib/io";
import { ASSETS_DIR, ensureDataDir, REPO_ROOT, tablePath } from "./lib/paths";

const SCRIPT_TAG = "extract-icons";

/** Longest-side target for downsampled facility icons (matches curation). */
const FACILITY_ICON_SIZE = 126;

const DEFAULT_IMAGES_DIR =
  path.join(ASSETS_DIR, "assets/beyond/dynamicassets/gameplay/ui/sprites");
const IMAGES_DIR = process.env.ENDFIELD_IMAGES_DIR ?? DEFAULT_IMAGES_DIR;

const CONSTANTS_PATH = path.join(REPO_ROOT, "src", "types", "constants.ts");
const ITEMS_OUT_DIR = path.join(REPO_ROOT, "public", "images", "items");
const FACILITIES_OUT_DIR = path.join(
  REPO_ROOT,
  "public",
  "images",
  "facilities",
);

interface RawItem {
  iconId?: string;
}

interface SyncStats {
  copied: string[];
  present: number;
  missingSource: string[];
  noMapping: string[];
}

/**
 * Alpha-trim + box-downsample a building render so its longest side is
 * `FACILITY_ICON_SIZE` px, then write it to `dest`. Never upscales.
 */
function writeFacilityIcon(src: string, dest: string): void {
  const png = PNG.sync.read(fs.readFileSync(src));
  const { width, height, data } = png;

  // 1. Alpha bounding box.
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error(`fully transparent sprite: ${src}`);
  const srcW = maxX - minX + 1;
  const srcH = maxY - minY + 1;

  // 2. Target size (fit longest side; never upscale).
  const scale = Math.min(1, FACILITY_ICON_SIZE / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  // 3. Box-filter resample over the trimmed region, alpha-weighted so
  //    transparent texels don't bleed dark fringes into edge pixels.
  const out = new PNG({ width: outW, height: outH });
  for (let oy = 0; oy < outH; oy++) {
    const y0 = minY + Math.floor((oy * srcH) / outH);
    const y1 = minY + Math.max(Math.ceil(((oy + 1) * srcH) / outH), 1);
    for (let ox = 0; ox < outW; ox++) {
      const x0 = minX + Math.floor((ox * srcW) / outW);
      const x1 = minX + Math.max(Math.ceil(((ox + 1) * srcW) / outW), 1);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let y = y0; y < Math.min(y1, minY + srcH); y++) {
        for (let x = x0; x < Math.min(x1, minX + srcW); x++) {
          const i = (y * width + x) * 4;
          const alpha = data[i + 3];
          r += data[i] * alpha;
          g += data[i + 1] * alpha;
          b += data[i + 2] * alpha;
          a += alpha;
          n++;
        }
      }
      const o = (oy * outW + ox) * 4;
      out.data[o] = a > 0 ? Math.round(r / a) : 0;
      out.data[o + 1] = a > 0 ? Math.round(g / a) : 0;
      out.data[o + 2] = a > 0 ? Math.round(b / a) : 0;
      out.data[o + 3] = n > 0 ? Math.round(a / n) : 0;
    }
  }
  fs.writeFileSync(dest, PNG.sync.write(out));
}

function syncIcons(
  ids: string[],
  outDir: string,
  sourceFor: (id: string) => string[] | null,
  overwrite: boolean,
  write: (src: string, dest: string) => void = fs.copyFileSync,
): SyncStats {
  const stats: SyncStats = {
    copied: [],
    present: 0,
    missingSource: [],
    noMapping: [],
  };
  fs.mkdirSync(outDir, { recursive: true });
  for (const id of ids) {
    const dest = path.join(outDir, `${id}.png`);
    if (!overwrite && fs.existsSync(dest)) {
      stats.present++;
      continue;
    }
    const candidates = sourceFor(id);
    if (!candidates || candidates.length === 0) {
      stats.noMapping.push(id);
      continue;
    }
    const src = candidates.find((c) => fs.existsSync(c));
    if (!src) {
      stats.missingSource.push(`${id} (tried ${candidates.join(", ")})`);
      continue;
    }
    write(src, dest);
    stats.copied.push(`${id}  <-  ${path.relative(IMAGES_DIR, src)}`);
  }
  return stats;
}

function report(label: string, s: SyncStats): void {
  console.log(`  ${label}:`);
  console.log(`    already present (skipped):  ${s.present}`);
  console.log(`    copied:                     ${s.copied.length}`);
  for (const c of s.copied) console.log(`      + ${c}`);
  if (s.noMapping.length > 0) {
    console.log(
      `    WARNING: no icon mapping for ${s.noMapping.length} id(s): ${s.noMapping.join(", ")}`,
    );
  }
  if (s.missingSource.length > 0) {
    console.log(
      `    WARNING: source sprite missing for ${s.missingSource.length} id(s):`,
    );
    for (const m of s.missingSource) console.log(`      - ${m}`);
  }
}

export function run(): void {
  ensureDataDir(SCRIPT_TAG);
  if (!fs.existsSync(IMAGES_DIR)) {
    console.error(`[${SCRIPT_TAG}] ENDFIELD_IMAGES_DIR not found: ${IMAGES_DIR}`);
    console.error(
      `[${SCRIPT_TAG}] Set ENDFIELD_IMAGES_DIR to the AnimeStudio sprite ` +
        `export (…/gameplay/ui/sprites) or place it at ${DEFAULT_IMAGES_DIR}`,
    );
    process.exit(1);
  }
  const overwrite = process.argv.includes("--overwrite");
  console.log(`[${SCRIPT_TAG}] Image export: ${IMAGES_DIR}`);
  console.log(`[${SCRIPT_TAG}] Mode: ${overwrite ? "OVERWRITE" : "missing-only"}`);

  const itemTable = readJsonWithHashIdsAsStrings<Record<string, RawItem>>(
    tablePath("ItemTable"),
  );

  const itemIds = parseEnumBlock(CONSTANTS_PATH, "ItemId")
    .entries.map((e) => e.value)
    .filter((v) => !v.startsWith("__")); // sentinels have no icons
  const facilityIds = parseEnumBlock(CONSTANTS_PATH, "FacilityId").entries.map(
    (e) => e.value,
  );

  const itemIconDir = path.join(IMAGES_DIR, "itemicon");
  const itemStats = syncIcons(
    itemIds,
    ITEMS_OUT_DIR,
    (id) => {
      const iconId = itemTable[id]?.iconId;
      const name = iconId && iconId.length > 0 ? iconId : id;
      return [path.join(itemIconDir, `${name}.png`)];
    },
    overwrite,
  );

  const buildingImageDir = path.join(IMAGES_DIR, "factory", "buildingimage");
  const facilityStats = syncIcons(
    facilityIds,
    FACILITIES_OUT_DIR,
    (id) => [path.join(buildingImageDir, `image_${id}.png`)],
    overwrite,
    writeFacilityIcon,
  );

  console.log("");
  console.log(`[${SCRIPT_TAG}] Done.`);
  report("items", itemStats);
  report("facilities", facilityStats);
  if (itemStats.copied.length > 0) {
    console.log(
      `[${SCRIPT_TAG}] Item icons changed — re-run \`pnpm run extract:item-colors\`.`,
    );
  }
}
