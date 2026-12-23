/**
 * Explicit laterality of a request: "left", "right" or "both" (also "bilateral", "each side", and the
 * words for them in the supported languages). Laterality is never part of a structure's identity; it
 * only selects the `.l` / `.r` raw names of paired structures.
 */
import { isBilateralToken, isSideNoun, sideOfToken, tokenize, type Side } from "../queryAnalysis.js";

export type Laterality = "left" | "right" | "both" | "none";

export interface ParsedLaterality {
  laterality: Laterality;
  /** True when the request itself names a side (as opposed to a plural form hinting at both). */
  explicit: boolean;
  /** The tokens of the request that are not laterality words. */
  remaining: string[];
}

const SIDE_NAME: Readonly<Record<Side, Laterality>> = { l: "left", r: "right" };

/** The laterality a single normalised token expresses, or null when it is no laterality word. */
export function lateralityOfToken(token: string): Exclude<Laterality, "none"> | null {
  const side = sideOfToken(token);
  if (side !== null) return SIDE_NAME[side] as Exclude<Laterality, "none">;
  return isBilateralToken(token) ? "both" : null;
}

/** True for any word that only expresses a side ("left", "ambos", "both", "sides", "lado"). */
export function isLateralityWord(token: string): boolean {
  return lateralityOfToken(token) !== null || isSideNoun(token);
}

/** Merges the laterality words met in a request: "left" + "right" and any "both" mean both sides. */
export function combineLaterality(found: readonly Exclude<Laterality, "none">[]): Laterality {
  const distinct = new Set(found);
  if (distinct.size === 0) return "none";
  if (distinct.has("both") || distinct.size > 1) return "both";
  return [...distinct][0] ?? "none";
}

/** Parses the laterality of a request (text or already normalised tokens). */
export function parseLaterality(request: string | readonly string[]): ParsedLaterality {
  const tokens = typeof request === "string" ? tokenize(request) : request;
  const found: Exclude<Laterality, "none">[] = [];
  const remaining: string[] = [];
  for (const token of tokens) {
    const laterality = lateralityOfToken(token);
    if (laterality !== null) found.push(laterality);
    else if (!isSideNoun(token)) remaining.push(token);
  }
  return { laterality: combineLaterality(found), explicit: found.length > 0, remaining };
}

/**
 * The side a raw name carries: the `.l` / `.r` suffix, or a single "left" / "right" word. Neutral names
 * (and the `.s`, `.g`, `.t` kinds) have none.
 */
export function sideOfRawName(name: string): Side | null {
  const suffix = /\.([lr])$/i.exec(name)?.[1]?.toLowerCase();
  if (suffix === "l" || suffix === "r") return suffix;
  const words = tokenize(name.replace(/\.[a-z]$/i, ""));
  const hasLeft = words.includes("left");
  const hasRight = words.includes("right");
  if (hasLeft === hasRight) return null;
  return hasLeft ? "l" : "r";
}

/**
 * Applies a laterality to the candidate names of one structure.
 *  - left / right: the names of that side; neutral names only when the structure has no sided names;
 *    names of the opposite side are never returned.
 *  - both: the sided names of both sides (neutral names only when there are none).
 *  - none: everything.
 */
export function selectBySide<T extends { side: Side | null }>(items: readonly T[], laterality: Laterality): T[] {
  if (laterality === "none") return [...items];
  if (laterality === "both") {
    const sided = items.filter((item) => item.side !== null);
    return sided.length > 0 ? sided : [...items];
  }
  const wanted: Side = laterality === "left" ? "l" : "r";
  const onSide = items.filter((item) => item.side === wanted);
  return onSide.length > 0 ? onSide : items.filter((item) => item.side === null);
}
