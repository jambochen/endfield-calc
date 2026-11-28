import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Repo root = two levels up from `scripts/lib/`. */
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
const extractRoot = path.resolve(REPO_ROOT, "..", "endfield-data-extract");
export const ASSETS_DIR = process.env.ENDFIELD_ASSETS_DIR ?? path.join(extractRoot, "EndfieldAssets");
export const DEFAULT_DATA_DIR = path.join(extractRoot, "EndfieldData");
export const DATA_DIR = process.env.ENDFIELD_DATA_DIR ?? DEFAULT_DATA_DIR;
export const TABLE_DIR = path.join(DATA_DIR, "TableCfg");

/** Absolute path to a `TableCfg/<name>.json` file. */
export function tablePath(name: string): string {
  return path.join(TABLE_DIR, `${name}.json`);
}

/**
 * Verify `ENDFIELD_DATA_DIR` is reachable, else print a help message
 * and `process.exit(1)`. Pass the calling script's tag for the error
 * prefix (e.g. `"extract-items"`).
 */
export function ensureDataDir(scriptTag: string): void {
  if (!fs.existsSync(DATA_DIR)) {
    console.error(`[${scriptTag}] ENDFIELD_DATA_DIR not found: ${DATA_DIR}`);
    console.error(
      `[${scriptTag}] Set ENDFIELD_DATA_DIR env var or place game data at ${DEFAULT_DATA_DIR}`,
    );
    process.exit(1);
  }
}
