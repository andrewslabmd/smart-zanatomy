/**
 * Pure alias resolver: reads a request (or one entity phrase) in any supported language, finds the aliases
 * it contains and maps them to canonical terms and finally to exact raw catalog names.
 *  1. exact alias match, longest span first (English, Latin, French, Spanish, Portuguese, Italian, lay synonyms);
 *  2. the same through singular readings of plural words (a plural also means "both sides");
 *  3. typo tolerant match (edit distance, trigram, Soundex) of what is left.
 * Laterality (left / right / both) is parsed separately and applied to the `.l` / `.r` raw names; raw names
 * are only ever copied from the catalog.
 */
import type { Catalog, CatalogItem } from "../glbCatalog.js";
import { isConjunctionToken, isNonEntityWord, type Side } from "../queryAnalysis.js";
import type { AliasIndex } from "./aliasIndex.js";
import { aliasKeyOf, isFunctionWord, singularVariants } from "./aliasText.js";
import { baseOfRawName } from "./buildAliases.js";
import { fuzzyMatch, MIN_FUZZY_LENGTH, type FuzzyMethod } from "./fuzzy.js";
import { parseLaterality, selectBySide, sideOfRawName, type Laterality, type ParsedLaterality } from "./laterality.js";

export type AliasMatchMethod = "exact" | "singular" | "fuzzy";

export interface AliasMatch {
  /** The words of the request the alias was read from. */
  text: string;
  /** The alias key that matched. */
  key: string;
  /** Canonical terms (indexes into the alias data) the alias designates. */
  termIds: number[];
  method: AliasMatchMethod;
  fuzzy?: FuzzyMethod;
  /** The matched word was a plural form: without an explicit side it means both sides. */
  plural: boolean;
  /** 1 for an exact match, lower for a plural or misspelled one. */
  score: number;
}

export interface AliasResolution {
  laterality: ParsedLaterality;
  matches: AliasMatch[];
  /** Entity words no alias explains. */
  unmatched: string[];
}

export interface AliasItems {
  resolution: AliasResolution;
  items: CatalogItem[];
}

const MAX_SPAN = 6;
const MAX_FUZZY_SPAN = 4;
const MAX_FUZZY_TERMS = 4;
const SINGULAR_SCORE = 0.95;

/** A word that ends an alias span: a conjunction, or a verb / stop word that is not a plain function word. */
function isBoundary(token: string): boolean {
  return isConjunctionToken(token) || (isNonEntityWord(token) && !isFunctionWord(token));
}

interface KeyVariant {
  key: string;
  plural: boolean;
}

/** The keys a span of words can be looked up by: as typed, then through singular readings of plural words. */
function keyVariants(words: readonly string[]): KeyVariant[] {
  const base = aliasKeyOf(words);
  if (base.length === 0) return [];
  const variants: KeyVariant[] = [{ key: base, plural: false }];
  const parts = base.split(" ");
  const last = parts[parts.length - 1] ?? "";
  for (const singular of singularVariants(last)) {
    variants.push({ key: [...parts.slice(0, -1), singular].join(" "), plural: true });
  }
  if (parts.length > 1) {
    const all = parts.map((part) => singularVariants(part)[0] ?? part).join(" ");
    if (all !== base) variants.push({ key: all, plural: true });
  }
  return variants;
}

function exactAt(tokens: readonly string[], start: number, index: AliasIndex): { length: number; match: AliasMatch } | null {
  for (let length = Math.min(MAX_SPAN, tokens.length - start); length >= 1; length -= 1) {
    const span = tokens.slice(start, start + length);
    if (isFunctionWord(span[0] ?? "") || isFunctionWord(span[length - 1] ?? "")) continue;
    if (span.some(isConjunctionToken)) continue;
    for (const variant of keyVariants(span)) {
      const termIds = index.lookup(variant.key);
      if (termIds === undefined) continue;
      const method = variant.plural ? "singular" : "exact";
      const match: AliasMatch = {
        text: span.join(" "),
        key: variant.key,
        termIds: [...termIds],
        method,
        plural: variant.plural,
        score: variant.plural ? SINGULAR_SCORE : 1,
      };
      return { length, match };
    }
  }
  return null;
}

export interface FuzzyCandidate {
  keys: string[];
  distance: number;
  score: number;
  method: FuzzyMethod;
}

/** The closest alias keys of a typed text (all keys tied for the best hit), or null when none is close. */
export function closestKeys(typed: string, index: AliasIndex): FuzzyCandidate | null {
  let best: FuzzyCandidate | null = null;
  for (const key of index.keys()) {
    const hit = fuzzyMatch(typed, key);
    if (hit === null) continue;
    if (best === null || hit.distance < best.distance || (hit.distance === best.distance && hit.score > best.score)) {
      best = { keys: [key], distance: hit.distance, score: hit.score, method: hit.method };
    } else if (hit.distance === best.distance && hit.score === best.score) {
      best.keys.push(key);
    }
  }
  return best;
}

function fuzzyAt(tokens: readonly string[], start: number, index: AliasIndex): { length: number; match: AliasMatch } | null {
  for (let length = Math.min(MAX_FUZZY_SPAN, tokens.length - start); length >= 1; length -= 1) {
    const span = tokens.slice(start, start + length);
    if (isFunctionWord(span[0] ?? "") || isFunctionWord(span[length - 1] ?? "")) continue;
    const typed = aliasKeyOf(span);
    if (typed.length < MIN_FUZZY_LENGTH || !/^[a-z ]+$/.test(typed)) continue;
    const best = closestKeys(typed, index);
    if (best === null) continue;
    const termIds = [...new Set(best.keys.flatMap((key) => index.lookup(key) ?? []))].sort((a, b) => a - b);
    if (termIds.length === 0 || termIds.length > MAX_FUZZY_TERMS) continue;
    const key = best.keys[0] ?? typed;
    const typedLast = typed.split(" ").at(-1) ?? "";
    const keyLast = key.split(" ").at(-1) ?? "";
    const plural = typedLast.endsWith("s") && !keyLast.endsWith("s");
    return {
      length,
      match: { text: span.join(" "), key, termIds, method: "fuzzy", fuzzy: best.method, plural, score: best.score },
    };
  }
  return null;
}

/** Finds the aliases of a request. Deterministic and free of any catalog access. */
export function resolveAliases(request: string, index: AliasIndex): AliasResolution {
  const laterality = parseLaterality(request);
  const tokens = laterality.remaining;
  const matches: { position: number; match: AliasMatch }[] = [];
  const used = new Set<number>();

  for (let position = 0; position < tokens.length; ) {
    const found = exactAt(tokens, position, index);
    if (found === null) {
      position += 1;
      continue;
    }
    matches.push({ position, match: found.match });
    for (let offset = 0; offset < found.length; offset += 1) used.add(position + offset);
    position += found.length;
  }

  const unmatched: string[] = [];
  for (let position = 0; position < tokens.length; ) {
    const token = tokens[position] ?? "";
    if (used.has(position) || isBoundary(token)) {
      position += 1;
      continue;
    }
    // A run of consecutive entity words that no exact alias explained.
    let end = position;
    while (end < tokens.length && !used.has(end) && !isBoundary(tokens[end] ?? "")) end += 1;
    const run = tokens.slice(position, end);
    for (let offset = 0; offset < run.length; ) {
      const found = fuzzyAt(run, offset, index);
      if (found === null) {
        const word = run[offset] ?? "";
        if (!isFunctionWord(word)) unmatched.push(word);
        offset += 1;
        continue;
      }
      matches.push({ position: position + offset, match: found.match });
      offset += found.length;
    }
    position = end;
  }

  matches.sort((a, b) => a.position - b.position);
  return { laterality, matches: matches.map((entry) => entry.match), unmatched };
}

const SIDE_LATERALITY: Readonly<Record<Side, Laterality>> = { l: "left", r: "right" };

/** The laterality word a catalog phrase side stands for (null = no side given). */
export function lateralityOfSide(side: Side | null): Laterality | undefined {
  return side === null ? undefined : SIDE_LATERALITY[side];
}

const itemsByBaseCache = new WeakMap<Catalog, Map<string, CatalogItem[]>>();

export function itemsByBase(catalog: Catalog): Map<string, CatalogItem[]> {
  let table = itemsByBaseCache.get(catalog);
  if (table === undefined) {
    table = new Map();
    for (const item of catalog.items) {
      const base = baseOfRawName(item.name);
      const list = table.get(base) ?? [];
      list.push(item);
      table.set(base, list);
    }
    itemsByBaseCache.set(catalog, table);
  }
  return table;
}

/** The effective laterality of one match: the explicit one of the request, else the hint, else plural = both. */
function lateralityOfMatch(match: AliasMatch, explicit: ParsedLaterality, hint: Laterality | undefined): Laterality {
  if (explicit.explicit) return explicit.laterality;
  if (hint !== undefined) return hint;
  return match.plural ? "both" : "none";
}

/** The exact raw catalog items of an alias match, the laterality applied. Names are never rewritten. */
export function itemsOfMatch(
  match: AliasMatch,
  index: AliasIndex,
  catalog: Catalog,
  laterality: Laterality,
): CatalogItem[] {
  const table = itemsByBase(catalog);
  const picked = new Map<string, CatalogItem>();
  for (const termId of match.termIds) {
    const term = index.terms[termId];
    if (term === undefined) continue;
    const candidates = term.bases.flatMap((base) =>
      (table.get(base) ?? []).map((item) => ({ item, side: sideOfRawName(item.name) })),
    );
    for (const { item } of selectBySide(candidates, laterality)) picked.set(item.name, item);
  }
  return [...picked.values()];
}

/**
 * Resolves a request to raw catalog items. `sideHint` is the laterality to use when the request words carry
 * none (an entity phrase whose side was parsed elsewhere).
 */
export function resolveAliasItems(
  request: string,
  catalog: Catalog,
  index: AliasIndex,
  sideHint?: Laterality,
): AliasItems {
  const resolution = resolveAliases(request, index);
  const picked = new Map<string, CatalogItem>();
  for (const match of resolution.matches) {
    const laterality = lateralityOfMatch(match, resolution.laterality, sideHint);
    for (const item of itemsOfMatch(match, index, catalog, laterality)) picked.set(item.name, item);
  }
  return { resolution, items: [...picked.values()] };
}
