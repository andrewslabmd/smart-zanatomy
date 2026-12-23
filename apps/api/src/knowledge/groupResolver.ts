/**
 * Group resolver: reads the entity phrases of a request (see `analyseQuery`: any supported language, lay
 * words, laterality) as anatomical groups of the group index and expands each to ALL the exact raw GLB names
 * of its members. Nothing is truncated and nothing is rewritten: names come from the group data, are kept only
 * when the model really has them, and the laterality of the phrase selects the `.l` / `.r` (and "left" /
 * "right" named) members.
 *
 * A phrase is looked up in tiers, the first with a result wins:
 *  1. exact: its words (each concept's typed spelling, translations and plural readings, misspellings read
 *     through the catalog) as a group name, plural / singular reading, or lay synonym;
 *  2. prefix: a group whose name starts with those words ("thoracic" -> "Thoracic skeleton");
 *  3. words: a group named with the same words in any order ("muscles of the larynx"), a lay or foreign term
 *     standing for a canonical one ("voice box" for "larynx");
 *  4. head: for a phrase with a relative clause ("the X that does Y"), the exact / words reading of X alone,
 *     when X names at least two concepts;
 *     4b. the same exact reading of the phrase without its "bone" noun ("hueso del talon" is the heel);
 *  4c. scoped: a concept names a region ("knee" is the "Knee joint") and the others name a structure that the
 *     members of the region contain ("the medial collateral ligament of the knee"): those members only;
 *  5. fuzzy: the closest group name or alias spelling of the typed words (edit distance, trigram, Soundex).
 * A phrase that is exactly the name of a raw structure is no group request at all (catalog layer).
 * A phrase that no group designates, or that points back to an earlier entity, is left to the other layers.
 */
import type { Catalog } from "../glbCatalog.js";
import type { QueryAnalysis, QueryPhrase, Side } from "../queryAnalysis.js";
import type { AliasIndex } from "./aliasIndex.js";
import { itemsByBase } from "./aliasResolver.js";
import { aliasKey, isGenericKey } from "./aliasText.js";
import type { Group } from "./buildGroups.js";
import type { GroupIndex } from "./groupIndex.js";
import { sideOfRawName } from "./laterality.js";

export type GroupMatchMethod = "exact" | "prefix" | "words" | "head" | "scoped" | "fuzzy";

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
  /** Raw names of a group a phrase designates only in part (see `findScopedGroups`), by group id. */
  scoped?: ReadonlyMap<string, readonly string[]>;
}

function firstFound(texts: readonly string[], lookup: (text: string) => Group[]): Group[] {
  for (const text of texts) {
    const groups = lookup(text);
    if (groups.length > 0) return groups;
  }
  return [];
}

/**
 * The groups designated by the head of a phrase that goes on with a relative clause ("the X that does Y"):
 * the clause says what X does, which no group name holds. Only a head of at least two concepts that is not
 * a raw structure itself counts, and only its exact and same-words readings: a one-word head ("the muscles")
 * is a category, not a structure, and the model reads the clause.
 */
function findHeadGroups(phrase: QueryPhrase, catalog: Catalog, groups: GroupIndex, aliasIndex?: AliasIndex): Group[] {
  const concepts = phrase.head ?? [];
  if (concepts.length < 2) return [];
  const head: QueryPhrase = { side: phrase.side, concepts };
  if (catalog.resolveExactEntity(head, Number.POSITIVE_INFINITY).length > 0) return [];
  const texts = spellings(catalog.correctPhrase(head).concepts);
  const exact = firstFound(texts, (text) => groups.find(text, aliasIndex, false));
  return exact.length > 0 ? exact : firstFound(texts, (text) => groups.findByWords(text, aliasIndex));
}

/** Spellings of the category noun "bone" in the concept alternatives of a phrase (see `GLOSSARY` of the query analysis). */
const BONE_WORDS: ReadonlySet<string> = new Set(["bone", "bones"]);

/**
 * The groups a phrase designates once its "bone" noun is left out ("the bone of the heel" is the heel, which
 * is a bone): a lay or foreign word for a bone is a complete designation, the noun only repeats its category.
 * Only the exact reading counts, and only when a noun was really dropped and a concept is left.
 */
function findWithoutCategoryNoun(
  phrase: QueryPhrase,
  catalog: Catalog,
  groups: GroupIndex,
  aliasIndex?: AliasIndex,
): Group[] {
  const concepts = catalog.correctPhrase(phrase).concepts;
  const rest = concepts.filter((concept) => !concept.some((alternative) => BONE_WORDS.has(alternative)));
  if (rest.length === 0 || rest.length === concepts.length) return [];
  return firstFound(spellings(rest), (text) => groups.find(text, aliasIndex, false));
}

/** A phrase that would select more names than this inside one region is not a precise designation. */
const MAX_SCOPED_NAMES = 60;

/** The regions (joints, limbs) a single concept of a phrase names: the groups of its shortest group name. */
function regionGroups(concept: readonly string[], groups: GroupIndex, aliasIndex?: AliasIndex): Group[] {
  for (const text of spellings([concept])) {
    const found = groups.find(text, aliasIndex, true);
    if (found.length === 0) continue;
    const shortest = Math.min(...found.map((group) => group.name.split(/\s+/).length));
    return found.filter((group) => group.name.split(/\s+/).length === shortest);
  }
  return [];
}

/**
 * "The X of the knee": one concept of the phrase names a region (a group such as "Knee joint") and the other
 * concepts name a structure that the region's members contain, whatever the raw names call the region
 * (they spell the medial collateral ligament of the knee as the tibial collateral ligament). The phrase is
 * then exactly those members, nothing else of the region and nothing of another one. Needs at least one
 * concept besides the region, and a non-empty answer inside the region.
 */
function findScopedGroups(phrase: QueryPhrase, catalog: Catalog, groups: GroupIndex, aliasIndex?: AliasIndex): Found | null {
  const concepts = catalog.correctPhrase(phrase).concepts;
  if (concepts.length < 2) return null;
  for (const [at, concept] of concepts.entries()) {
    const rest = concepts.filter((_, index) => index !== at);
    for (const region of regionGroups(concept, groups, aliasIndex)) {
      const members = catalog.resolveWithin(groups.wholeMembers(region), { side: phrase.side, concepts: rest }, MAX_SCOPED_NAMES);
      if (members.length > 0) {
        return { method: "scoped", groups: [region], scoped: new Map([[region.id, members.map((item) => item.name)]]) };
      }
    }
  }
  return null;
}

/**
 * A reading of a phrase (exact, same words, misspelling), with the groups that are named after a raw structure of the model reduced to
 * that structure. Z-Anatomy files a structure's branches and the muscles it supplies under a group of the
 * structure's own name ("Sciatic nerve"); a foreign or lay name of the structure (an alias) designates the
 * structure itself, exactly as its English raw name does (see the entity check of `findGroups`), never that whole
 * family. The structure's raw names are the group's scope; any other group stays whole.
 */
function ownStructures(method: GroupMatchMethod, found: Group[], catalog: Catalog): Found {
  const table = itemsByBase(catalog);
  const scoped = new Map<string, readonly string[]>();
  for (const group of found) {
    const own = table.get(group.name);
    if (own !== undefined && own.length > 0) scoped.set(group.id, own.map((item) => item.name));
  }
  return scoped.size === 0 ? { method, groups: found } : { method, groups: found, scoped };
}

function findGroups(phrase: QueryPhrase, catalog: Catalog, groups: GroupIndex, aliasIndex?: AliasIndex): Found | null {
  const corrected = catalog.correctPhrase(phrase);
  const texts = spellings(corrected.concepts);
  // A phrase that is exactly the name of some raw structure is that structure (not the group that merely
  // owns it and its branches): the catalog layer answers it.
  const entity = catalog.resolveExactEntity(phrase, Number.POSITIVE_INFINITY);
  if (entity.length > 0) {
    // A word the catalog does not know is read as a misspelling of its closest raw word ("talon" -> "talus"),
    // which makes the phrase look like a raw structure. When the typed words are a lay or foreign term of a
    // group ("talon" is the heel) that shares no structure with that respelling, the designation wins.
    const respelled = corrected.concepts.some((concept, at) => concept.length !== phrase.concepts[at]?.length);
    const lay = respelled ? firstFound(spellings(phrase.concepts), (text) => groups.findByTerm(text, aliasIndex)) : [];
    const members = new Set(lay.flatMap((group) => groups.wholeMembers(group)));
    return lay.length > 0 && !entity.some((item) => members.has(item.name)) ? { method: "exact", groups: lay } : null;
  }
  const exact = firstFound(texts, (text) => groups.find(text, aliasIndex, false));
  if (exact.length > 0) return ownStructures("exact", exact, catalog);
  const prefix = firstFound(texts, (text) => groups.find(text, aliasIndex, true));
  if (prefix.length > 0) return { method: "prefix", groups: prefix };
  const sameWords = firstFound(texts, (text) => groups.findByWords(text, aliasIndex));
  if (sameWords.length > 0) return ownStructures("words", sameWords, catalog);
  const head = findHeadGroups(phrase, catalog, groups, aliasIndex);
  if (head.length > 0) return { method: "head", groups: head };
  const bare = findWithoutCategoryNoun(phrase, catalog, groups, aliasIndex);
  if (bare.length > 0) return { method: "words", groups: bare };
  const scoped = findScopedGroups(phrase, catalog, groups, aliasIndex);
  if (scoped !== null) return scoped;
  const typed = phrase.concepts.map((concept) => concept[0] ?? "").join(" ");
  const fuzzy = groups.fuzzyFind(typed, aliasIndex);
  return fuzzy.length > 0 ? ownStructures("fuzzy", fuzzy, catalog) : null;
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
  scope?: readonly string[],
): ResolvedGroup | null {
  const present = catalog.itemsByNames(scope ?? index.wholeMembers(group)).map((item) => item.name);
  const names = namesOfSide(present, side);
  // A partial reading of a group is a group of its own: it must never replace the whole group of another phrase.
  return names.length === 0 ? null : { id: scope === undefined ? group.id : `${group.id}#scoped`, name: group.name, method, side, names };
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
  const resolved = found.groups.flatMap(
    (group) => resolveGroup(group, found.method, phrase.side, catalog, groups, found.scoped?.get(group.id)) ?? [],
  );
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
