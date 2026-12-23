/**
 * Loader and lookups of the generated anatomical group index (data/knowledge/groups.json, see
 * generateGroups.ts). A group maps a real Z-Anatomy collection / parent object to the exact raw GLB node
 * names of its members. Nothing here touches the model: names are returned exactly as the GLB spells them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AliasIndex } from "./aliasIndex.js";
import { closestKeys } from "./aliasResolver.js";
import { aliasKey, aliasKeyOf, compareStrings, isFunctionWord, singularVariants, stemWord, wordsOf } from "./aliasText.js";
import { groupIdOf, groupKey, parseGroupData, type Group, type GroupData } from "./buildGroups.js";
import { fuzzyMatch, MIN_FUZZY_LENGTH } from "./fuzzy.js";
import { LAY_SYNONYMS } from "./laySynonyms.js";
import { GROUP_PARTS, GROUP_SYNONYMS, type GroupParts, type GroupSynonym } from "./groupSynonyms.js";

export type { Group, GroupData } from "./buildGroups.js";

/** apps/api/<src|dist>/knowledge -> repository root, the same depth from the sources and the build. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const GROUP_DATA_PATH = path.join(REPO_ROOT, "data", "knowledge", "groups.json");

export const EMPTY_GROUP_DATA: GroupData = {
  version: 1,
  source: "",
  stats: {
    sourceMembers: 0,
    matchedMembers: 0,
    unmatchedMembers: 0,
    unmatchedHelperMembers: 0,
    unmatchedOtherMembers: 0,
    unmatchedOtherSample: [],
    glbMeshes: 0,
    glbMeshesInNoGroup: 0,
    groupsBuilt: 0,
    groupsWithoutMembers: 0,
    droppedCycleEdges: 0,
  },
  groups: [],
};

const MAX_FUZZY_GROUPS = 4;

/** Shortest uninterrupted shared start that makes two words one stem ("larynx" / "laryngeal"). */
const MIN_STEM_PREFIX = 5;
/** Longest run of words of a request that is read as one lay / foreign term when substituted. */
const MAX_SUBSTITUTED_WORDS = 4;
/** A term that many structures share is no synonym of any of them. */
const MAX_SUBSTITUTE_TERMS = 3;
const MAX_WORD_VARIANTS = 24;

/**
 * Whether two words are the same word for the purpose of naming a group: equal, a plural reading of each
 * other, or a noun and its adjective sharing a stem that covers all but at most the last letter of the shorter
 * one ("larynx" / "laryngeal", "thorax" / "thoracic"; never "intercostal" / "internal").
 */
export function sameWordStem(a: string, b: string): boolean {
  if (a === b || stemWord(a) === stemWord(b)) return true;
  const shorter = Math.min(a.length, b.length);
  let shared = 0;
  while (shared < shorter && a[shared] === b[shared]) shared++;
  return shared >= MIN_STEM_PREFIX && shared >= shorter - 1;
}

function wordKey(word: string): string {
  return stemWord(word).slice(0, MIN_STEM_PREFIX);
}

/** The words of a text that carry meaning (articles and prepositions removed), without repeats. */
function contentWords(text: string): string[] {
  return [...new Set(wordsOf(text).filter((word) => !isFunctionWord(word)))];
}

export class GroupIndex {
  readonly groups: readonly Group[];
  private readonly byId = new Map<string, Group>();
  private readonly idsByAliasKey = new Map<string, string[]>();
  private containing: Map<string, Group[]> | null = null;
  private wordTable: { words: string[][]; byKey: Map<string, number[]> } | null = null;

  constructor(
    readonly data: GroupData,
    private readonly synonyms: readonly GroupSynonym[] = [],
    private readonly parts: readonly GroupParts[] = [],
    private readonly laySynonyms: readonly GroupSynonym[] = [],
  ) {
    this.groups = data.groups;
    for (const group of data.groups) {
      this.byId.set(group.id, group);
      const key = aliasKey(group.name);
      this.idsByAliasKey.set(key, [...(this.idsByAliasKey.get(key) ?? []), group.id]);
    }
  }

  get size(): number {
    return this.groups.length;
  }

  get(id: string): Group | undefined {
    return this.byId.get(id);
  }

  /** The group of an exact Z-Anatomy name ("Heart", "Cranial nerves"), accents and case aside. */
  byName(name: string): Group | undefined {
    return this.byId.get(groupIdOf(groupKey(name)));
  }

  /** Groups without a parent: the top of the hierarchy. */
  roots(): Group[] {
    return this.groups.filter((group) => group.parents.length === 0);
  }

  childrenOf(id: string): Group[] {
    return (this.byId.get(id)?.children ?? []).flatMap((child) => this.byId.get(child) ?? []);
  }

  parentsOf(id: string): Group[] {
    return (this.byId.get(id)?.parents ?? []).flatMap((parent) => this.byId.get(parent) ?? []);
  }

  /**
   * Every raw name of a group as a whole: its own members first, then those of all its sub-groups (children,
   * transitively) and of the groups declared as parts of it; each part sorted, each name once. Placeholder
   * nodes without a single letter in their name (Z-Anatomy keeps a few "????????" objects) are no structure
   * and are left out.
   */
  wholeMembers(group: Group): string[] {
    const names = new Set<string>(sortedNames(group.members));
    const seen = new Set<string>();
    const pending: Group[] = [...this.childrenOf(group.id)];
    for (const part of this.parts) {
      if (aliasKey(part.group) === aliasKey(group.name)) {
        for (const name of part.parts) pending.push(...this.exact(aliasKey(name)));
      }
    }
    const rest = new Set<string>();
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      for (const member of next.members) rest.add(member);
      pending.push(...this.childrenOf(next.id));
    }
    for (const name of sortedNames([...rest])) names.add(name);
    return [...names].filter((name) => /\p{L}/u.test(name));
  }

  /** Every group a raw GLB node belongs to, the most specific (smallest) group first. */
  groupsContaining(rawName: string): Group[] {
    if (this.containing === null) {
      const table = new Map<string, Group[]>();
      for (const group of this.groups) {
        for (const member of group.members) table.set(member, [...(table.get(member) ?? []), group]);
      }
      for (const list of table.values()) {
        list.sort((a, b) => a.members.length - b.members.length || compareStrings(a.id, b.id));
      }
      this.containing = table;
    }
    return this.containing.get(rawName) ?? [];
  }

  /**
   * Groups a word or phrase designates. Tried in order, the first step with a result wins: the exact group
   * name, its singular / plural reading, a lay synonym (the alias index and the group synonyms), and last a
   * group whose name starts with the phrase's words ("rotator cuff" -> "Rotator cuff muscles"). The last,
   * loosest step is skipped when `allowPrefix` is false.
   */
  find(text: string, aliasIndex?: AliasIndex, allowPrefix = true): Group[] {
    const key = aliasKey(text);
    if (key.length === 0) return [];
    const steps: Array<() => Group[]> = [
      () => this.exact(key),
      () => this.pluralVariants(key).flatMap((variant) => this.exact(variant)),
      () => this.viaSynonyms(key, aliasIndex),
    ];
    if (allowPrefix) steps.push(() => this.byWordPrefix(key));
    for (const step of steps) {
      const found = unique(step());
      if (found.length > 0) return found;
    }
    return [];
  }

  /**
   * Groups a word or phrase designates as a lay or foreign term only: a synonym of the group data or the alias
   * index ("talon" for the calcaneus), never the group's own name. Empty when the text is no such term.
   */
  findByTerm(text: string, aliasIndex?: AliasIndex): Group[] {
    const key = aliasKey(text);
    return key.length === 0 ? [] : unique(this.viaSynonyms(key, aliasIndex));
  }

  /**
   * Groups whose name is made of the same words as a phrase, in any order ("muscles of the larynx" is the
   * "Laryngeal muscles"). A word is the same as another one when `sameWordStem`; a run of words that is a lay or
   * foreign term of the alias index ("voice box") may stand for the words of its canonical term ("larynx"). Both
   * the phrase and the group name must have at least two words: a single word is the exact lookup's business.
   */
  findByWords(text: string, aliasIndex?: AliasIndex): Group[] {
    const words = contentWords(text);
    if (words.length < 2) return [];
    const table = this.words();
    for (const variant of this.wordVariants(words, aliasIndex)) {
      const candidates = new Set<number>();
      for (const word of variant) for (const at of table.byKey.get(wordKey(word)) ?? []) candidates.add(at);
      const found = [...candidates].sort((a, b) => a - b).flatMap((at) => {
        const group = this.groups[at];
        const own = table.words[at];
        if (group === undefined || own === undefined) return [];
        const covered = variant.every((word) => own.some((other) => sameWordStem(word, other)));
        return covered && own.every((other) => variant.some((word) => sameWordStem(word, other))) ? [group] : [];
      });
      if (found.length > 0) return unique(found);
    }
    return [];
  }

  /**
   * The word lists a phrase can be read as: its own words first, then each run of its words that is a lay or
   * foreign term, replaced by the words of what it designates: the canonical term of an alias, or the group a
   * synonym of the group data or of the lay data targets.
   */
  private wordVariants(words: readonly string[], aliasIndex?: AliasIndex): string[][] {
    const variants: string[][] = [[...words]];
    for (let length = Math.min(MAX_SUBSTITUTED_WORDS, words.length); length >= 1; length--) {
      for (let start = 0; start + length <= words.length; start++) {
        const rest = [...words.slice(0, start), ...words.slice(start + length)];
        for (const designated of this.designations(aliasKeyOf(words.slice(start, start + length)), aliasIndex)) {
          const variant = [...new Set([...rest, ...contentWords(designated)])];
          if (variants.length < MAX_WORD_VARIANTS) variants.push(variant);
        }
      }
    }
    return variants;
  }

  /** The names (canonical terms, group names) a lay or foreign key designates; none for an ambiguous key. */
  private designations(key: string, aliasIndex?: AliasIndex): string[] {
    const names: string[] = [];
    const ids = aliasIndex?.lookup(key) ?? [];
    if (ids.length > 0 && ids.length <= MAX_SUBSTITUTE_TERMS) {
      for (const id of ids) names.push(aliasIndex?.terms[id]?.en ?? "");
    }
    for (const synonym of [...this.synonyms, ...this.laySynonyms]) {
      if (synonym.terms.some((term) => aliasKey(term) === key)) names.push(...synonym.targets);
    }
    return names.filter((name) => name.length > 0);
  }

  private words(): { words: string[][]; byKey: Map<string, number[]> } {
    if (this.wordTable === null) {
      const byKey = new Map<string, number[]>();
      const words = this.groups.map((group, at) => {
        const own = contentWords(group.name);
        if (own.length >= 2) for (const key of new Set(own.map(wordKey))) byKey.set(key, [...(byKey.get(key) ?? []), at]);
        return own;
      });
      this.wordTable = { words, byKey };
    }
    return this.wordTable;
  }

  /**
   * Groups designated by a misspelled word or phrase: the closest group names (edit distance, trigram,
   * Soundex), else the groups of the closest alias spellings. Ties are kept; a text that is equally close to
   * more than `MAX_FUZZY_GROUPS` names is too ambiguous and gives none.
   */
  fuzzyFind(text: string, aliasIndex?: AliasIndex): Group[] {
    const typed = aliasKey(text);
    if (typed.length < MIN_FUZZY_LENGTH || !/^[a-z ]+$/.test(typed)) return [];
    const own = this.closestGroupKeys(typed);
    if (own.length > 0) return own.length > MAX_FUZZY_GROUPS ? [] : unique(own.flatMap((key) => this.exact(key)));
    if (aliasIndex === undefined) return [];
    const best = closestKeys(typed, aliasIndex);
    if (best === null) return [];
    const termIds = new Set(best.keys.flatMap((key) => aliasIndex.lookup(key) ?? []));
    if (termIds.size > MAX_FUZZY_GROUPS) return [];
    const terms = [...termIds].sort((a, b) => a - b).flatMap((id) => aliasIndex.terms[id] ?? []);
    return unique(terms.flatMap((term) => this.exact(aliasKey(term.en))));
  }

  private closestGroupKeys(typed: string): string[] {
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestScore = 0;
    let keys: string[] = [];
    for (const key of this.idsByAliasKey.keys()) {
      const hit = fuzzyMatch(typed, key);
      if (hit === null) continue;
      const better = hit.distance < bestDistance || (hit.distance === bestDistance && hit.score > bestScore);
      if (better) {
        bestDistance = hit.distance;
        bestScore = hit.score;
        keys = [key];
      } else if (hit.distance === bestDistance && hit.score === bestScore) {
        keys.push(key);
      }
    }
    return keys;
  }

  private exact(key: string): Group[] {
    return (this.idsByAliasKey.get(key) ?? []).flatMap((id) => this.byId.get(id) ?? []);
  }

  private pluralVariants(key: string): string[] {
    const words = key.split(" ");
    const last = words[words.length - 1] ?? "";
    const head = words.slice(0, -1);
    const variants = [...singularVariants(last), `${last}s`];
    return variants.map((variant) => [...head, variant].join(" "));
  }

  private viaSynonyms(key: string, aliasIndex?: AliasIndex): Group[] {
    const keys = [key, ...this.pluralVariants(key)];
    const found: Group[] = [];
    // The lay synonyms name English terms; when such a term is the name of a group but no alias term of the data
    // ("Larynx", "Pharynx", "Large intestine") the alias index cannot resolve it, so the group is read here.
    for (const synonym of [...this.synonyms, ...this.laySynonyms]) {
      if (synonym.terms.some((term) => keys.includes(aliasKey(term)))) {
        for (const target of synonym.targets) found.push(...this.exact(aliasKey(target)));
      }
    }
    if (aliasIndex !== undefined) {
      for (const candidate of keys) {
        for (const id of aliasIndex.lookup(candidate) ?? []) {
          const term = aliasIndex.terms[id];
          if (term !== undefined) found.push(...this.exact(aliasKey(term.en)));
        }
      }
    }
    return found;
  }

  private byWordPrefix(key: string): Group[] {
    const prefix = `${key} `;
    return this.groups
      .filter((group) => `${aliasKey(group.name)} `.startsWith(prefix))
      .sort((a, b) => wordsOf(a.name).length - wordsOf(b.name).length || compareStrings(a.id, b.id));
  }

  /** Members that are not nodes of the given model, grouped by group id (empty when the index is consistent). */
  unmatchedMembers(glbNames: ReadonlySet<string>): Map<string, string[]> {
    const result = new Map<string, string[]>();
    for (const group of this.groups) {
      const missing = group.members.filter((member) => !glbNames.has(member));
      if (missing.length > 0) result.set(group.id, missing);
    }
    return result;
  }
}

function sortedNames(names: readonly string[]): string[] {
  return [...names].sort(compareStrings);
}

function unique(groups: readonly Group[]): Group[] {
  return [...new Map(groups.map((group) => [group.id, group])).values()];
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Reads generated group data; a missing file gives empty data (no groups). */
export function readGroupData(file: string = GROUP_DATA_PATH): GroupData {
  try {
    return parseGroupData(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if (isMissingFile(error)) return EMPTY_GROUP_DATA;
    throw error;
  }
}

let cachedIndex: GroupIndex | null = null;

/** The group index of the repository (generated data plus the group synonyms), read once. */
export function loadGroupIndex(): GroupIndex {
  cachedIndex ??= new GroupIndex(readGroupData(), GROUP_SYNONYMS, GROUP_PARTS, LAY_SYNONYMS);
  return cachedIndex;
}
