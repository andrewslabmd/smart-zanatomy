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
import { aliasKey, compareStrings, singularVariants, wordsOf } from "./aliasText.js";
import { groupIdOf, groupKey, parseGroupData, type Group, type GroupData } from "./buildGroups.js";
import { fuzzyMatch, MIN_FUZZY_LENGTH } from "./fuzzy.js";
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

export class GroupIndex {
  readonly groups: readonly Group[];
  private readonly byId = new Map<string, Group>();
  private readonly idsByAliasKey = new Map<string, string[]>();
  private containing: Map<string, Group[]> | null = null;

  constructor(
    readonly data: GroupData,
    private readonly synonyms: readonly GroupSynonym[] = [],
    private readonly parts: readonly GroupParts[] = [],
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
    for (const synonym of this.synonyms) {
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
  cachedIndex ??= new GroupIndex(readGroupData(), GROUP_SYNONYMS, GROUP_PARTS);
  return cachedIndex;
}
