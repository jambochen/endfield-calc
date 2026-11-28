/**
 * Locale-namespace writer shared across name-emitting extract scripts.
 *
 * The app-lang → game-lang map mirrors `i18next.config.ts` and is the
 * single source of truth for "what locales do we ship". Game-data
 * `I18nTextTable_*.json` uses a different language tag (`CN`, `TC`, …)
 * than the app (`zh-Hans`, `zh-Hant`, …); this map bridges them.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { readJson, toLF } from "./io";
import { REPO_ROOT, tablePath } from "./paths";

/** App locale → game I18nTextTable suffix. */
export const LANG_MAP: Record<string, string> = {
  en: "EN",
  "zh-Hans": "CN",
  "zh-Hant": "TC",
  ja: "JP",
  ko: "KR",
  ru: "RU",
  // Game has only Mexican Spanish (MX) and Brazilian Portuguese (BR); use MX for `es`.
  es: "MX",
};

export type I18nTable = Record<string, string>;

/** Load `I18nTextTable_<gameLang>.json`, or return null if missing. */
export function loadI18nTable(gameLang: string): I18nTable | null {
  const p = tablePath(`I18nTextTable_${gameLang}`);
  if (!fs.existsSync(p)) return null;
  return readJson<I18nTable>(p);
}

/**
 * Write a flat `Record<string, string>` name bundle to
 * `public/locales/<appLang>/<namespace>.json`, sorted by key with a
 * trailing newline (stable diff).
 *
 * `preserveExisting`: when true, keys present in the existing file but
 * NOT in `bundle` are carried forward. Used by recipe-name extraction
 * to keep hand-curated synthetic-recipe translations (whose ids don't
 * exist upstream) across re-runs. Returns the count of preserved keys.
 */
export function writeNameBundle(
  appLang: string,
  namespace: string,
  bundle: Record<string, string>,
  preserveExisting = false,
): { outPath: string; preserved: number } {
  const outDir = path.join(REPO_ROOT, "public", "locales", appLang);
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${namespace}.json`);

  let preserved = 0;
  if (preserveExisting && fs.existsSync(outPath)) {
    try {
      const existing = readJson<I18nTable>(outPath);
      for (const [k, v] of Object.entries(existing)) {
        if (typeof v !== "string" || v.length === 0) continue;
        if (bundle[k] === undefined) {
          bundle[k] = v;
          preserved++;
        }
      }
    } catch {
      // Existing file unreadable / malformed — drop preservation silently.
    }
  }

  const sorted: Record<string, string> = {};
  for (const k of Object.keys(bundle).sort()) sorted[k] = bundle[k];

  const text = JSON.stringify(sorted, null, 2) + "\n";
  fs.writeFileSync(outPath, toLF(text), "utf-8");
  return { outPath, preserved };
}
