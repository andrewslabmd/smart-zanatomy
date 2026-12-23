import type { Side } from "./laterality.js";

/**
 * Helpers over the exact raw GLB node names. Raw names are only ever read here, never changed:
 * every name handed back by the knowledge layer is a string taken verbatim from the catalog.
 */

const SUFFIX_PATTERN = /\.(l|r|s|g|t)$/;

/** English structure name without the Z-Anatomy type suffix (.l .r .s .g .t). */
export function rawBaseName(rawName: string): string {
  return rawName.replace(SUFFIX_PATTERN, "");
}

/** Side encoded in the raw name: the `.l` / `.r` suffix, else a leading "Left " / "Right ". */
export function rawSide(rawName: string): Side | null {
  if (rawName.endsWith(".l")) return "left";
  if (rawName.endsWith(".r")) return "right";
  const lower = rawBaseName(rawName).toLowerCase();
  if (lower.startsWith("left ")) return "left";
  if (lower.startsWith("right ")) return "right";
  return null;
}

/** Keeps the names on the requested side; midline / unsided names are always kept. */
export function filterBySide(rawNames: readonly string[], side: Side | null): string[] {
  if (side === null) return [...rawNames];
  return rawNames.filter((name) => {
    const own = rawSide(name);
    return own === null || own === side;
  });
}
