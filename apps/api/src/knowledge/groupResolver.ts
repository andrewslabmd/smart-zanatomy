/**
 * Group resolver: reads the entity phrases of a request (see `analyseQuery`: any supported language, lay
 * words, laterality) as anatomical groups of the group index and expands each to ALL the exact raw GLB names
 * of its members. Nothing is truncated and nothing is rewritten: names come from the group data, are kept only
 * when the model really has them, and the laterality of the phrase selects the `.l` / `.r` (and "left" /
 * "right" named) members.
 *
 * A phrase is looked up in three tiers, the first with a result wins:
 *  1. exact: its words (each concept's typed spelling, translations and plural readings, misspellings read
 *     through the catalog) as a group name, plural / singular reading, or lay synonym;
 *  2. prefix: a group whose name starts with those words ("thoracic" -> "Thoracic skeleton");
 *  3. fuzzy: the closest group name or alias spelling of the typed words (edit distance, trigram, Soundex).
 * A phrase that is exactly the name of a raw structure is no group request at all (catalog layer).
 * A phrase that no group designates, or that points back to an earlier entity, is left to the other layers.
 */
import type { Catalog } from "../glbCatalog.js";
import type { QueryAnalysis, QueryPhrase, Side } from "../queryAnalysis.js";
import type { AliasIndex } from "./aliasIndex.js";
import { aliasKey, isGenericKey } from "./aliasText.js";
import type { Group } from "./buildGroups.js";
import type { GroupIndex } from "./groupIndex.js";
import { sideOfRawName } from "./laterality.js";

export type GroupMatchMethod = "exact" | "prefix" | "fuzzy";

export interface ResolvedGroup {
  id: string;
  /** The group's name as Z-Anatomy spells it. */
  name: string;
  method: GroupMatchMethod;
  /** The side the request asked for (null: both / unspecified). */
  side: Side | null;
  /** Every exact raw name of the group present in the model, the side applied. Never empty. */
  names: string[];
}

export interface PhraseGroups {
  groups: ResolvedGroup[];
  /** The union of the groups' names, each once. */
  names: string[];
}

export interface GroupResolution {
  /** One entry per phrase of the analysis: null when no group designates the phrase. */
  phrases: (PhraseGroups | null)[];
  /** Every resolved group of the request, each once. */
  groups: ResolvedGroup[];
  /** Every name of every resolved group, each once. */
  names: string[];
}

export const EMPTY_GROUP_RESOLUTION: GroupResolution = { phrases: [], groups: [], names: [] };

/** Cap on the spelling combinations tried for a phrase whose concepts have many alternatives each. */
const MAX_COMBINATIONS = 64;

/** The texts a phrase can be spelled as: one alternative per concept, the typed ones first. */
function spellings(concepts: readonly (readonly string[])[]): string[] {
  let texts: string[] = [""];
  for (const concept of concepts) {
    texts = texts.flatMap((prefix) => concept.map((alternative) => (prefix === "" ? alternative : `${prefix} ${alternative}`)));
    texts = texts.slice(0, MAX_COMBINATIONS);
  }
  return texts.filter((text) => !isGenericKey(aliasKey(text)));
}

interface Found {
  method: GroupMatchMethod;
  groups: Group[];
}

function firstFound(texts: readonly string[], lookup: (text: string) => Group[]): Group[] {
  for (const text of texts) {
    const groups = lookup(text);
    if (groups.length > 0) return groups;
  }
  return [];
}

function findGroups(phrase: QueryPhrase, catalog: Catalog, groups: GroupIndex, aliasIndex?: AliasIndex): Found | null {
  const texts = spellings(catalog.correctPhrase(phrase).concepts);
  // A phrase that is exactly the name of some raw structure is that structure (not the group that merely
  // owns it and its branches): the catalog layer answers it.
  if (catalog.resolveExactEntity(phrase, Number.POSITIVE_INFINITY).length > 0) return null;
  const exact = firstFound(texts, (text) => groups.find(text, aliasIndex, false));
  if (exact.length > 0) return { method: "exact", groups: exact };
  const prefix = firstFound(texts, (text) => groups.find(text, aliasIndex, true));
  if (prefix.length > 0) return { method: "prefix", groups: prefix };
  const typed = phrase.concepts.map((concept) => concept[0] ?? "").join(" ");
  const fuzzy = groups.fuzzyFind(typed, aliasIndex);
  return fuzzy.length > 0 ? { method: "fuzzy", groups: fuzzy } : null;
}

/** Members of the side asked for; neutral members belong to both sides and stay. */
export function namesOfSide(names: readonly string[], side: Side | null): string[] {
  if (side === null) return [...names];
  return names.filter((name) => {
    const own = sideOfRawName(name);
    return own === null || own === side;
  });
}

function resolveGroup(
  group: Group,
  method: GroupMatchMethod,
  side: Side | null,
  catalog: Catalog,
  index: GroupIndex,
): ResolvedGroup | null {
  const present = catalog.itemsByNames(index.wholeMembers(group)).map((item) => item.name);
  const names = namesOfSide(present, side);
  return names.length === 0 ? null : { id: group.id, name: group.name, method, side, names };
}

function resolvePhrase(
  phrase: QueryPhrase,
  catalog: Catalog,
  groups: GroupIndex,
  aliasIndex?: AliasIndex,
): PhraseGroups | null {
  // A phrase pointing back to an earlier entity ("its branches") is read together with it by the catalog layer.
  if (phrase.concepts.length === 0 || (phrase.context?.length ?? 0) > 0) return null;
  const found = findGroups(phrase, catalog, groups, aliasIndex);
  if (found === null) return null;
  const resolved = found.groups.flatMap((group) => resolveGroup(group, found.method, phrase.side, catalog, groups) ?? []);
  if (resolved.length === 0) return null;
  return { groups: resolved, names: [...new Set(resolved.flatMap((group) => group.names))] };
}

/** Resolves every phrase of an analysed request to the groups it designates. Deterministic. */
export function resolveGroups(
  analysis: QueryAnalysis,
  catalog: Catalog,
  groups: GroupIndex,
  aliasIndex?: AliasIndex,
): GroupResolution {
  const phrases = analysis.phrases.map((phrase) => resolvePhrase(phrase, catalog, groups, aliasIndex));
  const unique = new Map<string, ResolvedGroup>();
  for (const entry of phrases) {
    for (const group of entry?.groups ?? []) unique.set(`${group.id}/${group.side ?? ""}`, group);
  }
  const resolved = [...unique.values()];
  return { phrases, groups: resolved, names: [...new Set(resolved.flatMap((group) => group.names))] };
}
