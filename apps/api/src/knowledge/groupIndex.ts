/**
 * Loader and lookups of the generated anatomical group index (data/knowledge/groups.json, see
 * generateGroups.ts). A group maps a real Z-Anatomy collection / parent object to the exact raw GLB node
 * names of its members. Nothing here touches the model: names are returned exactly as the GLB spells them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AliasIndex } from "./aliasIndex.js";
import { aliasKey, compareStrings, singularVariants, wordsOf } from "./aliasText.js";
import { groupIdOf, groupKey, parseGroupData, type Group, type GroupData } from "./buildGroups.js";
import { GROUP_SYNONYMS, type GroupSynonym } from "./groupSynonyms.js";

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

export class GroupIndex {
  readonly groups: readonly Group[];
  private readonly byId = new Map<string, Group>();
  private readonly idsByAliasKey = new Map<string, string[]>();
  private containing: Map<string, Group[]> | null = null;

  constructor(
    readonly data: GroupData,
    private readonly synonyms: readonly GroupSynonym[] = [],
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
   * group whose name starts with the phrase's words ("rotator cuff" -> "Rotator cuff muscles").
   */
  find(text: string, aliasIndex?: AliasIndex): Group[] {
    const key = aliasKey(text);
    if (key.length === 0) return [];
    const steps: Array<() => Group[]> = [
      () => this.exact(key),
      () => this.pluralVariants(key).flatMap((variant) => this.exact(variant)),
      () => this.viaSynonyms(key, aliasIndex),
      () => this.byWordPrefix(key),
    ];
    for (const step of steps) {
      const found = unique(step());
      if (found.length > 0) return found;
    }
    return [];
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
  cachedIndex ??= new GroupIndex(readGroupData(), GROUP_SYNONYMS);
  return cachedIndex;
}
