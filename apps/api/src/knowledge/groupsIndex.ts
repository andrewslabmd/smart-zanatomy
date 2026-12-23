import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { Catalog } from "../glbCatalog.js";

/**
 * Anatomical group index (knowledge layer 1).
 *
 * A group maps a real Z-Anatomy collection / label hierarchy node (or a curated union of them)
 * to the EXACT raw mesh names of the GLB catalog. Member names are never rewritten.
 */

export const GROUP_INDEX_VERSION = 1;

export const groupKindSchema = z.enum(["collection", "label", "curated"]);
export type GroupKind = z.infer<typeof groupKindSchema>;

export const groupSourceSchema = z.enum(["collection", "label", "name", "curated"]);
export type GroupSource = z.infer<typeof groupSourceSchema>;

export const anatomyGroupSchema = z.object({
  /** Stable, unique, URL-safe identifier derived from the raw group name. */
  id: z.string().min(1),
  /** Raw Blender collection / label name (kept verbatim, e.g. "5: Cardiovascular system"). */
  name: z.string().min(1),
  kind: groupKindSchema,
  /** Which evidence contributed members: collection links, label (.g) parenting, exact name stems, curation. */
  sources: z.array(groupSourceSchema).min(1),
  /** Raw names from the root of the hierarchy down to this group. */
  path: z.array(z.string()).min(1),
  parent: z.string().nullable(),
  children: z.array(z.string()),
  aliases: z.array(z.string()),
  /** Exact raw GLB mesh names, including every descendant group's members. Sorted. */
  members: z.array(z.string()).min(1),
});
export type AnatomyGroup = z.infer<typeof anatomyGroupSchema>;

export const groupIndexStatsSchema = z.object({
  groups: z.number().int().nonnegative(),
  glbMeshNames: z.number().int().nonnegative(),
  glbNamesInAnyGroup: z.number().int().nonnegative(),
  glbNamesWithoutGroup: z.number().int().nonnegative(),
  /** Blender mesh/curve objects linked to a group that are not in the GLB (helpers, insertions...). */
  unmatchedMembers: z.object({
    memberships: z.number().int().nonnegative(),
    distinctObjects: z.number().int().nonnegative(),
    bySuffix: z.record(z.string(), z.number().int().nonnegative()),
  }),
});
export type GroupIndexStats = z.infer<typeof groupIndexStatsSchema>;

export const groupIndexSchema = z.object({
  version: z.literal(GROUP_INDEX_VERSION),
  source: z.object({
    blendFile: z.string(),
    blenderVersion: z.string(),
    glbFile: z.string(),
  }),
  stats: groupIndexStatsSchema,
  groups: z.array(anatomyGroupSchema),
});
export type GroupIndexData = z.infer<typeof groupIndexSchema>;

/** Lower-case, strips the "N: " collection ordinal and punctuation, folds simple plurals. */
export function normalizeGroupKey(text: string): string {
  const tokens = text
    .toLowerCase()
    .replace(/^\s*\d+\s*:\s*/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((token) => token.length > 0);
  return tokens.map(foldPlural).join(" ");
}

/** `normalizeGroupKey` over accent-folded text, so "Cráneo" and "craneo" share one key. */
export function foldedGroupKey(text: string): string {
  return normalizeGroupKey(text.normalize("NFD").replace(/\p{M}+/gu, ""));
}

function foldPlural(token: string): string {
  if (token.length > 3 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith("s") && !/(ss|us|is)$/.test(token)) return token.slice(0, -1);
  return token;
}

export interface GroupMatch {
  group: AnatomyGroup;
  /** 0 = exact name/alias/id, 1 = key prefix, 2 = whole-word containment. */
  rank: number;
}

export interface MemberValidation {
  checked: number;
  matched: number;
  unmatched: { groupId: string; member: string }[];
}

interface KeyedGroup {
  group: AnatomyGroup;
  keys: string[];
}

export class GroupIndex {
  readonly groups: readonly AnatomyGroup[];
  private readonly byId: ReadonlyMap<string, AnatomyGroup>;
  private readonly keyed: readonly KeyedGroup[];

  constructor(readonly data: GroupIndexData) {
    this.groups = data.groups;
    this.byId = new Map(data.groups.map((group) => [group.id, group]));
    this.keyed = data.groups.map((group) => ({
      group,
      keys: [...new Set([group.name, group.id, ...group.aliases].map(normalizeGroupKey))],
    }));
  }

  get size(): number {
    return this.groups.length;
  }

  get(id: string): AnatomyGroup | undefined {
    return this.byId.get(id);
  }

  children(id: string): AnatomyGroup[] {
    return (this.get(id)?.children ?? []).flatMap((childId) => this.get(childId) ?? []);
  }

  /** Groups from the hierarchy root down to (and including) the given group. */
  lineage(id: string): AnatomyGroup[] {
    const chain: AnatomyGroup[] = [];
    const seen = new Set<string>();
    let current = this.get(id);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.unshift(current);
      current = current.parent === null ? undefined : this.get(current.parent);
    }
    return chain;
  }

  /** Every group that contains the exact raw mesh name. */
  groupsContaining(rawName: string): AnatomyGroup[] {
    return this.groups.filter((group) => group.members.includes(rawName));
  }

  /** Case/plural/punctuation-insensitive lookup. Best matches first; ties favour larger groups. */
  find(query: string, limit = 10): GroupMatch[] {
    const key = normalizeGroupKey(query);
    if (key === "") return [];
    const padded = ` ${key} `;
    const matches: GroupMatch[] = [];
    for (const { group, keys } of this.keyed) {
      let best: number | null = null;
      for (const candidate of keys) {
        let rank: number | null = null;
        if (candidate === key) rank = 0;
        else if (candidate.startsWith(`${key} `)) rank = 1;
        else if (` ${candidate} `.includes(padded)) rank = 2;
        if (rank !== null && (best === null || rank < best)) best = rank;
      }
      if (best !== null) matches.push({ group, rank: best });
    }
    matches.sort(
      (a, b) =>
        a.rank - b.rank ||
        b.group.members.length - a.group.members.length ||
        (a.group.name < b.group.name ? -1 : a.group.name > b.group.name ? 1 : 0),
    );
    return matches.slice(0, limit);
  }

  /** Checks every member against the exact names of the GLB catalog. */
  validate(catalog: Catalog): MemberValidation {
    const unmatched: MemberValidation["unmatched"] = [];
    let checked = 0;
    for (const group of this.groups) {
      for (const member of group.members) {
        checked += 1;
        if (!catalog.names.has(member)) unmatched.push({ groupId: group.id, member });
      }
    }
    return { checked, matched: checked - unmatched.length, unmatched };
  }
}

export const emptyGroupIndex = new GroupIndex({
  version: GROUP_INDEX_VERSION,
  source: { blendFile: "", blenderVersion: "", glbFile: "" },
  stats: {
    groups: 0,
    glbMeshNames: 0,
    glbNamesInAnyGroup: 0,
    glbNamesWithoutGroup: 0,
    unmatchedMembers: { memberships: 0, distinctObjects: 0, bySuffix: {} },
  },
  groups: [],
});

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Parses and structurally validates index JSON (ids unique, parent/children references resolve). */
export function parseGroupIndex(json: unknown): GroupIndex {
  const data = groupIndexSchema.parse(json);
  const ids = new Set<string>();
  for (const group of data.groups) {
    if (ids.has(group.id)) throw new Error(`Duplicate group id: ${group.id}`);
    ids.add(group.id);
  }
  for (const group of data.groups) {
    if (group.parent !== null && !ids.has(group.parent)) {
      throw new Error(`Group ${group.id} references unknown parent ${group.parent}`);
    }
    for (const child of group.children) {
      if (!ids.has(child)) throw new Error(`Group ${group.id} references unknown child ${child}`);
    }
  }
  return new GroupIndex(data);
}

/** Loads the committed group index. A missing file yields an empty index. */
export async function loadGroupIndex(filePath: string): Promise<GroupIndex> {
  try {
    return parseGroupIndex(JSON.parse(await readFile(filePath, "utf8")) as unknown);
  } catch (error) {
    if (isMissingFile(error)) return emptyGroupIndex;
    throw error;
  }
}
