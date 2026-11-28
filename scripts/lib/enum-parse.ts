/**
 * Comment-safe TypeScript enum-block parsing for `src/types/constants.ts`.
 *
 * Reads `const <Name> = { KEY: "value", ... } as const;` blocks, capturing
 * per-key inline-comment context so the constants generator can preserve
 * hand-authored comments (e.g. the `TOOLS_ASSEBLING_MC_1` typo note and
 * the `LIQUID_CLEAN_GATE_1` synthetic-facility explanation) verbatim
 * across regenerations.
 *
 * The regex anchors on `^\s*KEY: "value"` to avoid matching the word
 * inside a `// ...` line comment (the loose pattern would also fire on
 * `// NOTE: "assebling"` and similar).
 */
import * as fs from "node:fs";

export interface EnumEntry {
  /** Enum key, e.g. `TOOLS_ASSEBLING_MC_1`. */
  key: string;
  /** Enum value, e.g. `tools_assebling_mc_1`. */
  value: string;
  /**
   * Verbatim leading-comment text (including the leading `//` and the
   * trailing newline of each line). Empty string when the key has no
   * associated comment block. Sourced from contiguous indent-prefixed
   * `// ...` lines immediately preceding the key line within the body.
   */
  leadingComment: string;
}

export interface ParsedEnum {
  entries: EnumEntry[];
  /** Character offset of `const <Name> = {` in the source file. */
  blockStart: number;
  /** Character offset of `} as const;` (exclusive of the literal). */
  blockEnd: number;
}

/**
 * Parse an enum block, capturing per-key leading comments. Throws if
 * the block isn't found or has zero entries.
 */
export function parseEnumBlock(
  filePath: string,
  enumName: string,
): ParsedEnum {
  const text = fs.readFileSync(filePath, "utf-8");
  const header = `const ${enumName} = {`;
  const start = text.indexOf(header);
  if (start < 0) {
    throw new Error(`enum-parse: '${header}' not found in ${filePath}`);
  }
  const closeLit = "} as const;";
  const end = text.indexOf(closeLit, start);
  if (end < 0) {
    throw new Error(
      `enum-parse: closing '${closeLit}' not found for ${enumName} in ${filePath}`,
    );
  }

  // Slice the body strictly between `{` and `}`, line-split it, and walk
  // line-by-line so we can attach contiguous `//` comments to the next
  // key line. We intentionally do NOT use a single regex — that would
  // discard the comment-key adjacency we need.
  const bodyStart = start + header.length;
  const bodyEnd = end;
  const body = text.slice(bodyStart, bodyEnd);
  // Strip trailing `\r` so CRLF and LF behave identically. The key regex
  // happens to consume `\r` via `\s*` before `$`, but the comment regex's
  // `.*` stops at `\r` (line terminator) — leaving `$` un-matched.
  const lines = body.split("\n").map((l) => l.replace(/\r$/, ""));

  const keyRe = /^\s*([A-Z_][A-Z0-9_]*)\s*:\s*"([^"]+)"\s*,?\s*$/;
  const keyWrappedHeadRe = /^\s*([A-Z_][A-Z0-9_]*)\s*:\s*$/;
  const valueOnlyRe = /^\s*"([^"]+)"\s*,?\s*$/;
  const commentRe = /^\s*\/\/.*$/;

  const entries: EnumEntry[] = [];
  let pendingComment: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (commentRe.test(line)) {
      pendingComment.push(line);
      continue;
    }
    let m = keyRe.exec(line);
    if (m) {
      entries.push({
        key: m[1],
        value: m[2],
        leadingComment:
          pendingComment.length === 0 ? "" : pendingComment.join("\n") + "\n",
      });
      pendingComment = [];
      continue;
    }
    m = keyWrappedHeadRe.exec(line);
    if (m && i + 1 < lines.length) {
      const next = valueOnlyRe.exec(lines[i + 1]);
      if (next) {
        entries.push({
          key: m[1],
          value: next[1],
          leadingComment:
            pendingComment.length === 0
              ? ""
              : pendingComment.join("\n") + "\n",
        });
        pendingComment = [];
        i++; // consume value line
        continue;
      }
    }
    // Blank line or unrecognised content — flush any pending comment so
    // it doesn't accidentally attach to a far-away key.
    if (/^\s*$/.test(line)) {
      pendingComment = [];
    }
  }

  if (entries.length === 0) {
    throw new Error(
      `enum-parse: parsed 0 entries from ${enumName} in ${filePath}`,
    );
  }

  return { entries, blockStart: start, blockEnd: end + closeLit.length };
}
