/**
 * TypeScript codegen helpers shared across data emitters.
 *
 * Targets the formatting conventions already used by `src/types/constants.ts`
 * and `src/data/{facilities,recipes,items}.ts`:
 *   - 2-space indent
 *   - 80-column soft wrap for enum entries (matches Prettier's default
 *     behaviour for long key+value pairs)
 *   - sentinels (`__X__`) sort before regular keys, otherwise alphabetic
 */

/** Game-data id (`item_x`, `recipe_y_1`, `facility_z`) → enum key. */
export function idToEnumKey(id: string): string {
  return id.toUpperCase();
}

/**
 * Sort comparator: sentinels (`__X__`) first, then default `localeCompare`.
 *
 * Default `localeCompare` (treating `_` as a primary-strength word
 * separator) matches the existing `constants.ts` ordering for the
 * ItemId/RecipeId bodies — verified empirically:
 *   - `ITEM_FBOTTLE_COPPER_*` group before `ITEM_FBOTTLE_COPPERENR_*`
 *     group (codepoint sort would interleave them).
 *   - `ITEM_FBOTTLE_COPPER_GRASS_1` before `ITEM_FBOTTLE_COPPERENR_ACID`
 *     (`ignorePunctuation: true` would re-interleave on the trailing
 *     suffix).
 *
 * The lone exception is `FacilityId.LIQUID_CLEAN_GATE_1` — manually
 * inserted by hand AFTER `LIQUID_CLEANER_1` in the original, despite
 * `localeCompare` putting it BEFORE. The 1-entry positional diff after
 * regeneration is cosmetic; functionally the enum is identical.
 */
export function compareEnumKeys(a: string, b: string): number {
  const aSentinel = a.startsWith("__");
  const bSentinel = b.startsWith("__");
  if (aSentinel !== bSentinel) return aSentinel ? -1 : 1;
  return a.localeCompare(b, "en-US");
}

/**
 * Emit one enum entry line. Wraps the value onto a continuation line if
 * the joined single-line form exceeds 80 columns — matches the existing
 * file's formatting (see `RecipeId` in `src/types/constants.ts`).
 *
 * `indent` is the leading whitespace before the key (typically `"  "`
 * for top-level enum bodies). Continuation lines use `indent + "  "`.
 */
export function emitEnumLine(
  key: string,
  value: string,
  indent: string = "  ",
): string {
  const singleLine = `${indent}${key}: "${value}",`;
  if (singleLine.length <= 80) return singleLine;
  return `${indent}${key}:\n${indent}  "${value}",`;
}

export interface EnumEmitEntry {
  key: string;
  value: string;
  /**
   * Per-key leading comment text (verbatim, including trailing newline).
   * Empty string when no comment. Preserved across regeneration via
   * `enum-parse.parseEnumBlock`.
   */
  leadingComment?: string;
}

/**
 * Render the body of an enum block (the lines between `const X = {` and
 * `} as const;`) with sorted entries and preserved per-key comments.
 *
 * Returned text has a leading newline and a trailing newline; the caller
 * concatenates this between the header and closing literal.
 */
export function emitEnumBody(entries: EnumEmitEntry[]): string {
  const sorted = entries.slice().sort((a, b) => compareEnumKeys(a.key, b.key));
  const parts: string[] = [];
  for (const e of sorted) {
    if (e.leadingComment) parts.push(e.leadingComment);
    parts.push(emitEnumLine(e.key, e.value) + "\n");
  }
  return "\n" + parts.join("");
}
