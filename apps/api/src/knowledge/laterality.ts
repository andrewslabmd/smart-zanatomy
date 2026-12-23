import { foldText } from "./text.js";

/**
 * Laterality vocabulary. "left" / "right" are *not* ordinary search terms: they are parsed here and
 * applied as a side filter on the raw `.l` / `.r` names. Words in other languages come from the
 * TA2 "Left" / "Right" rows (see aliasData.ts) plus the inflected forms below.
 */

export type Side = "left" | "right";
export type Laterality = Side | "both";
export type LateralityClass = Laterality | "filler";

const BUILTIN_LEFT = [
  "left", "sinister", "sinistra", "sinistro", "sinistrum", "izquierdo", "izquierda", "izquierdos", "izquierdas",
  "gauche", "gauches", "esquerdo", "esquerda", "esquerdos", "esquerdas", "links", "linke", "linker", "linken", "linkes",
];
const BUILTIN_RIGHT = [
  "right", "dexter", "dextra", "dextrum", "destro", "destra", "derecho", "derecha", "derechos", "derechas",
  "droit", "droite", "droits", "droites", "direito", "direita", "direitos", "direitas", "rechts", "rechte", "rechter", "rechten", "rechtes",
];
const BUILTIN_BOTH = [
  "both", "bilateral", "bilaterally", "bilaterale", "bilateralis", "ambos", "ambas", "ambi", "ambe", "beide", "beiden",
  "entrambi", "entrambe", "deux",
];
/** Words that only talk about sides ("left side", "ambos lados") and carry no structure meaning. */
const BUILTIN_FILLER = ["side", "sides", "sided", "lado", "lados", "lato", "lati", "cote", "cotes", "seite", "seiten"];

export interface LateralityLexicon {
  readonly left: ReadonlySet<string>;
  readonly right: ReadonlySet<string>;
  readonly both: ReadonlySet<string>;
  readonly filler: ReadonlySet<string>;
}

/** Builds the lexicon; `extra` carries the side words found in the TA2 data. */
export function createLateralityLexicon(extra?: { left?: readonly string[]; right?: readonly string[] }): LateralityLexicon {
  const fold = (words: readonly string[]): string[] => words.map((word) => foldText(word).trim()).filter((word) => /^[a-z]+$/.test(word));
  return {
    left: new Set([...BUILTIN_LEFT, ...fold(extra?.left ?? [])]),
    right: new Set([...BUILTIN_RIGHT, ...fold(extra?.right ?? [])]),
    both: new Set(BUILTIN_BOTH),
    filler: new Set(BUILTIN_FILLER),
  };
}

export const DEFAULT_LATERALITY_LEXICON: LateralityLexicon = createLateralityLexicon();

/** Class of one folded token, or null when it is an ordinary word. */
export function classifyLateralityToken(token: string, lexicon: LateralityLexicon = DEFAULT_LATERALITY_LEXICON): LateralityClass | null {
  if (lexicon.left.has(token)) return "left";
  if (lexicon.right.has(token)) return "right";
  if (lexicon.both.has(token)) return "both";
  if (lexicon.filler.has(token)) return "filler";
  return null;
}

/** Combines side words: left + right (or "both") means both sides. */
export function mergeLaterality(current: Laterality | null, next: Laterality): Laterality {
  if (current === null || current === next) return next;
  return "both";
}

/** Message-level laterality from folded tokens, ignoring structures. `null` when no side is named. */
export function parseLateralityTokens(tokens: readonly string[], lexicon: LateralityLexicon = DEFAULT_LATERALITY_LEXICON): Laterality | null {
  let result: Laterality | null = null;
  for (const token of tokens) {
    const kind = classifyLateralityToken(token, lexicon);
    if (kind !== null && kind !== "filler") result = mergeLaterality(result, kind);
  }
  return result;
}
