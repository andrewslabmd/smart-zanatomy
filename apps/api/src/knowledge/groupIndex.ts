import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { normalizeText } from "../queryAnalysis.js";

/**
 * Layer 1 knowledge: real anatomical groups taken from Z-Anatomy's own hierarchy (Blender collections and
 * the `<Group>.g` parent empties). A group only ever lists exact raw GLB node names; it never renames them.
 *
 * Membership is stored compactly: a group lists the names it owns (`members`) and points at other groups
 * (`children` in the collection tree, `includes` for derived unions). Its full membership is the union of
 * all of them, computed by `GroupIndex.members`.
 */

export const GROUP_KINDS = ["system", "collection", "bilateral", "curated"] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

const groupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(GROUP_KINDS),
  aliases: z.array(z.string()).default([]),
  /** Child groups of the collection tree. */
  children: z.array(z.string()).default([]),
  /** Groups whose members are also members of this one (Left X + Right X, curated unions). */
  includes: z.array(z.string()).default([]),
  /** Raw GLB names owned directly by this group (not already covered by its children / includes). */
  members: z.array(z.string()).default([]),
  /** Number of distinct raw GLB names in the whole group (own + children + includes). */
  total: z.number().int().nonnegative(),
});

const statsSchema = z.object({
  groups: z.number().int().nonnegative(),
  byKind: z.record(z.number().int().nonnegative()),
  /** Mesh names in the raw GLB catalog. */
  modelMeshes: z.number().int().nonnegative(),
  modelMeshesGrouped: z.number().int().nonnegative(),
  modelMeshesUngrouped: z.number().int().nonnegative(),
  /** Distinct object names the Z-Anatomy hierarchy lists as group members, before GLB validation. */
  referencedObjects: z.number().int().nonnegative(),
  matchedObjects: z.number().int().nonnegative(),
  unmatchedObjects: z.object({
    total: z.number().int().nonnegative(),
    /** Labels, empties and `.g/.j/.t/.s/.st/.i` helper objects: never exported to the GLB by design. */
    helperOrLabel: z.number().int().nonnegative(),
    /** Anatomical mesh/curve objects that are absent from the GLB (empty geometry, curves...). */
    anatomicalNotExported: z.number().int().nonnegative(),
    anatomicalSamples: z.array(z.string()),
  }),
});

export const groupIndexSchema = z.object({
  version: z.literal(1),
  source: z.object({ blender: z.string(), model: z.string() }),
  stats: statsSchema,
  groups: z.array(groupSchema),
});

export type Group = z.infer<typeof groupSchema>;
export type GroupIndexStats = z.infer<typeof statsSchema>;
export type GroupIndexData = z.infer<typeof groupIndexSchema>;

export class GroupIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroupIndexError";
  }
}

export interface GroupValidation {
  /** Number of directly listed member names that were checked. */
  checked: number;
  /** Members that are not a raw GLB name. A healthy index has none. */
  unmatched: { groupId: string; name: string }[];
}

/** When several groups share a name, the more specific kind wins. */
const KIND_RANK: Record<GroupKind, number> = { curated: 0, bilateral: 1, collection: 2, system: 3 };

/** Accent-free lower-case words of a group name or query, single-spaced. */
export function groupKey(text: string): string {
  return normalizeText(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
    .join(" ");
}

function singularKey(key: string): string {
  return key.endsWith("s") ? key.slice(0, -1) : key;
}

export class GroupIndex {
  private readonly byId = new Map<string, Group>();
  private readonly parentOf = new Map<string, string>();
  private readonly byKey = new Map<string, Group[]>();
  private readonly memberCache = new Map<string, readonly string[]>();
  private groupsByMember: Map<string, string[]> | null = null;

  constructor(readonly data: GroupIndexData) {
    for (const group of data.groups) {
      if (this.byId.has(group.id)) throw new GroupIndexError(`Duplicate group id "${group.id}"`);
      this.byId.set(group.id, group);
    }
    for (const group of data.groups) {
      for (const ref of [...group.children, ...group.includes]) {
        if (!this.byId.has(ref)) throw new GroupIndexError(`Group "${group.id}" refers to unknown group "${ref}"`);
      }
      for (const child of group.children) this.parentOf.set(child, group.id);
    }
    this.assertAcyclic();
    for (const group of data.groups) {
      for (const key of new Set([group.name, ...group.aliases].map(groupKey))) {
        this.byKey.set(key, [...(this.byKey.get(key) ?? []), group]);
      }
    }
  }

  get size(): number {
    return this.data.groups.length;
  }

  get groups(): readonly Group[] {
    return this.data.groups;
  }

  get stats(): GroupIndexStats {
    return this.data.stats;
  }

  get(id: string): Group | undefined {
    return this.byId.get(id);
  }

  /** Parent in the collection tree; derived groups (bilateral, curated) and roots have none. */
  parent(id: string): Group | undefined {
    const parentId = this.parentOf.get(id);
    return parentId === undefined ? undefined : this.byId.get(parentId);
  }

  childrenOf(id: string): Group[] {
    return (this.byId.get(id)?.children ?? []).flatMap((child) => this.byId.get(child) ?? []);
  }

  /** Every raw GLB name of the group (own + children + includes), sorted and de-duplicated. */
  members(id: string): readonly string[] {
    const cached = this.memberCache.get(id);
    if (cached !== undefined) return cached;
    const group = this.byId.get(id);
    if (group === undefined) return [];
    const names = new Set(group.members);
    for (const ref of [...group.children, ...group.includes]) {
      for (const name of this.members(ref)) names.add(name);
    }
    const sorted = [...names].sort(compareText);
    this.memberCache.set(id, sorted);
    return sorted;
  }

  /** Ids of every group that contains the raw name, most specific (smallest) first. */
  groupsOf(name: string): string[] {
    if (this.groupsByMember === null) {
      const map = new Map<string, string[]>();
      for (const group of this.data.groups) {
        for (const member of this.members(group.id)) map.set(member, [...(map.get(member) ?? []), group.id]);
      }
      this.groupsByMember = map;
    }
    const ids = this.groupsByMember.get(name) ?? [];
    return [...ids].sort((a, b) => this.members(a).length - this.members(b).length || compareText(a, b));
  }

  /**
   * Groups whose name or alias equals the query (accent/case/punctuation-insensitive, plural tolerant).
   * Best first: more specific kind, then larger group.
   */
  find(query: string): Group[] {
    const key = groupKey(query);
    if (key.length === 0) return [];
    const exact = this.byKey.get(key);
    const found = exact ?? this.byKey.get(singularKey(key)) ?? this.byKey.get(`${key}s`) ?? [];
    return [...found].sort(
      (a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.total - a.total || compareText(a.id, b.id),
    );
  }

  /** Checks that every directly listed member is an exact raw GLB name. */
  validate(rawNames: { has(name: string): boolean }): GroupValidation {
    let checked = 0;
    const unmatched: GroupValidation["unmatched"] = [];
    for (const group of this.data.groups) {
      for (const name of group.members) {
        checked += 1;
        if (!rawNames.has(name)) unmatched.push({ groupId: group.id, name });
      }
    }
    return { checked, unmatched };
  }

  private assertAcyclic(): void {
    const done = new Set<string>();
    const visit = (id: string, stack: string[]): void => {
      if (done.has(id)) return;
      if (stack.includes(id)) throw new GroupIndexError(`Group cycle: ${[...stack, id].join(" -> ")}`);
      const group = this.byId.get(id);
      for (const ref of [...(group?.children ?? []), ...(group?.includes ?? [])]) visit(ref, [...stack, id]);
      done.add(id);
    };
    for (const id of this.byId.keys()) visit(id, []);
  }
}

/** Plain code-unit ordering: identical on every machine, unlike locale-aware comparison. */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export const emptyGroupIndex = new GroupIndex({
  version: 1,
  source: { blender: "", model: "" },
  stats: {
    groups: 0,
    byKind: {},
    modelMeshes: 0,
    modelMeshesGrouped: 0,
    modelMeshesUngrouped: 0,
    referencedObjects: 0,
    matchedObjects: 0,
    unmatchedObjects: { total: 0, helperOrLabel: 0, anatomicalNotExported: 0, anatomicalSamples: [] },
  },
  groups: [],
});

/** Default location of the committed group index: <repo>/data/knowledge/groups.json. */
export const GROUPS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "data",
  "knowledge",
  "groups.json",
);

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Parses and checks (schema, references, cycles) a group index document. */
export function parseGroupIndex(json: unknown): GroupIndex {
  return new GroupIndex(groupIndexSchema.parse(json));
}

/** Loads the committed group index. A missing file yields an empty index. */
export async function loadGroupIndex(filePath: string = GROUPS_PATH): Promise<GroupIndex> {
  try {
    return parseGroupIndex(JSON.parse(await readFile(filePath, "utf8")) as unknown);
  } catch (error) {
    if (isMissingFile(error)) return emptyGroupIndex;
    throw error;
  }
}
