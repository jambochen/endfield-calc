/**
 * JSON read/write helpers shared across extract scripts.
 *
 * The game-data dump uses 64-bit signed integers for localization hash
 * IDs (`*.id` fields under `name`/`desc`/etc.), which exceed
 * `Number.MAX_SAFE_INTEGER`. We side-step JS number precision by quoting
 * those values with a regex pre-pass before `JSON.parse`, so the IDs
 * survive as strings and can be looked up against the
 * `I18nTextTable_*.json` files (which already use string keys).
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type RawJson = Record<string, unknown>;

export function readJson<T = RawJson>(filePath: string): T {
  const text = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(text) as T;
}

/**
 * Hash-bearing keys whose `{ id: <int> }` wrappers should be pre-quoted
 * before parsing. `formulaDesc` covers the recipe-name extractor;
 * `name`/`desc`/`groupName`/`unlockDesc`/`domainName` cover the AIC
 * extractor's tables. Add new keys here as future tables surface them.
 */
const DEFAULT_HASH_KEYS = [
  "name",
  "desc",
  "groupName",
  "unlockDesc",
  "domainName",
  "formulaDesc",
] as const;

export function readJsonWithHashIdsAsStrings<T = RawJson>(
  filePath: string,
  hashKeys: readonly string[] = DEFAULT_HASH_KEYS,
): T {
  const text = fs.readFileSync(filePath, "utf-8");
  let safe = text;
  for (const key of hashKeys) {
    const re = new RegExp(`"${key}":\\s*\\{\\s*"id":\\s*(-?\\d+)`, "g");
    safe = safe.replace(re, `"${key}": { "id": "$1"`);
  }
  return JSON.parse(safe) as T;
}

/** Create parent dirs as needed, then write `content` verbatim. */
export function writeStable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf-8");
}

/**
 * Convert any `\r\n` (CRLF) line terminators in `text` to `\n` (LF),
 * matching the repo's `.gitattributes` mandate (`* text=auto eol=lf`).
 * Idempotent: existing `\n` sequences are preserved unchanged.
 */
export function toLF(text: string): string {
  return text.replace(/\r\n/g, "\n");
}
