import { z } from "zod";
import { normalizeText } from "../queryAnalysis.js";
import type { CuratedGroupDef } from "./curatedGroups.js";
import { compareText, type Group, type GroupIndexData, type GroupKind } from "./groupIndex.js";

/** What `apps/api/tools/extract-collections.py` writes from Startup.blend. */
export interface ExtractedCollection {
  name: string;
  objects: string[];
  children: ExtractedCollection[];
}

const extractedCollectionSchema: z.ZodType<ExtractedCollection> = z.lazy(() =>
  z.object({
    name: z.string(),
    objects: z.array(z.string()),
    children: z.array(extractedCollectionSchema),
  }),
);

export const extractedHierarchySchema = z.object({
  blender_version: z.string(),
  root_objects: z.array(z.string()),
  collections: z.array(extractedCollectionSchema),
  /** Object name -> parent object name (Z-Anatomy parents structures to `<Group>.g` empties). */
  parents: z.record(z.string()),
  /** Object name -> Blender object type. */
  types: z.record(z.string()),
});

export type ExtractedHierarchy = z.infer<typeof extractedHierarchySchema>;

/** The scene collection that nests the real, fine-grained hierarchy; its children become the roots. */
const BONUS_COLLECTION = "Bonus collection";
/** Top-level body-system collections are numbered ("4: Muscular system"). */
const SYSTEM_PREFIX = /^\d+:\s*/;
const GEOMETRY_TYPES = new Set(["MESH", "CURVE"]);
/** Helper objects the raw export deliberately leaves out of the GLB. */
const HELPER_SUFFIX = /\.(g|j|t|s|st|i)$/;
const SIDE_SUFFIX = /\.[lr]$/;
const SIDED_NAME = /^(left|right) (.+)$/i;
const MAX_UNMATCHED_SAMPLES = 25;

interface Node {
  group: Group;
  /** Names of the whole group (own + children). */
  names: Set<string>;
  /** Normalised names of the path from the root, used to resolve curated references. */
  path: string[];
  children: Node[];
}

function slug(text: string): string {
  const value = normalizeText(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
    .join("-");
  return value.length > 0 ? value : "group";
}

function pathKey(text: string): string {
  return slug(text);
}

/** Blender needs unique names, so Z-Anatomy appends apostrophes to duplicates; they are not part of the name. */
function displayName(raw: string, kind: GroupKind): string {
  const name = raw.replace(/'+$/, "").trim();
  return kind === "system" ? name.replace(SYSTEM_PREFIX, "") : name;
}

function union(sets: Iterable<ReadonlySet<string>>): Set<string> {
  const result = new Set<string>();
  for (const set of sets) for (const name of set) result.add(name);
  return result;
}

class GroupBuilder {
  private readonly glb: ReadonlySet<string>;
  private readonly kids = new Map<string, string[]>();
  private readonly usedIds = new Set<string>();
  private readonly considered = new Set<string>();
  private readonly descendantCache = new Map<string, readonly string[]>();

  constructor(
    private readonly hierarchy: ExtractedHierarchy,
    glbNames: ReadonlySet<string>,
    private readonly modelLabel: string,
  ) {
    this.glb = glbNames;
    for (const [child, parent] of Object.entries(hierarchy.parents)) {
      this.kids.set(parent, [...(this.kids.get(parent) ?? []), child]);
    }
  }

  build(curated: readonly CuratedGroupDef[]): GroupIndexData {
    const roots = this.buildRoots();
    const bilateral = this.bilateralGroups(roots, null);
    const tree = roots.flatMap((root) => this.flatten(root));
    const derivedBase = [...tree, ...bilateral];
    const curatedNodes = curated.map((def) => this.curatedGroup(def, derivedBase));
    const groups = [...curatedNodes, ...bilateral, ...tree].map((node) => node.group);
    return { version: 1, source: { blender: this.hierarchy.blender_version, model: this.modelLabel }, stats: this.stats(groups, tree), groups };
  }

  // ---- collection tree -------------------------------------------------------------------------------------

  private buildRoots(): Node[] {
    const roots: Node[] = [];
    for (const collection of this.hierarchy.collections) {
      if (collection.name === BONUS_COLLECTION) {
        for (const child of this.sorted(collection.children, "collection")) {
          roots.push(...this.buildCollection(child, null, [], "collection"));
        }
      } else {
        const kind: GroupKind = SYSTEM_PREFIX.test(collection.name) ? "system" : "collection";
        roots.push(...this.buildCollection(collection, null, [], kind));
      }
    }
    return roots.sort((a, b) => compareText(a.group.name, b.group.name) || compareText(a.group.id, b.group.id));
  }

  private sorted(collections: readonly ExtractedCollection[], kind: GroupKind): ExtractedCollection[] {
    return [...collections].sort((a, b) => compareText(displayName(a.name, kind), displayName(b.name, kind)));
  }

  private uniqueId(parentId: string | null, name: string): string {
    const base = parentId === null ? slug(name) : `${parentId}/${slug(name)}`;
    let id = base;
    for (let n = 2; this.usedIds.has(id); n += 1) id = `${base}-${n}`;
    this.usedIds.add(id);
    return id;
  }

  /** Empty groups (nothing of them in the GLB) are dropped, so this returns zero or one node. */
  private buildCollection(col: ExtractedCollection, parentId: string | null, parentPath: string[], kind: GroupKind): Node[] {
    const name = displayName(col.name, kind);
    const id = this.uniqueId(kind === "system" ? "system" : parentId, name);
    const nodePath = [...parentPath, pathKey(name)];
    const children = this.sorted(col.children, "collection").flatMap((child) => this.buildCollection(child, id, nodePath, "collection"));
    const childNames = union(children.map((child) => child.names));
    const own = [...this.candidates(col)].filter((object) => this.glb.has(object));
    const names = union([childNames, new Set(own)]);
    if (names.size === 0) return [];
    const members = own.filter((object) => !childNames.has(object)).sort(compareText);
    const group: Group = {
      id,
      name,
      kind,
      aliases: [],
      children: children.map((child) => child.group.id),
      includes: [],
      members,
      total: names.size,
    };
    return [{ group, names, path: nodePath, children }];
  }

  /**
   * Objects a collection designates: those it holds plus everything parented, at any depth, to its
   * `<name>.g` empty (Z-Anatomy's second hierarchy). Every one of them is recorded for the unmatched report.
   */
  private candidates(col: ExtractedCollection): Set<string> {
    const objects = new Set(col.objects);
    const empty = [col.name, col.name.replace(/'+$/, "").trim()].map((name) => `${name}.g`).find((name) => name in this.hierarchy.types);
    if (empty !== undefined) for (const descendant of this.descendants(empty)) objects.add(descendant);
    for (const object of objects) this.considered.add(object);
    return objects;
  }

  private descendants(root: string): readonly string[] {
    const cached = this.descendantCache.get(root);
    if (cached !== undefined) return cached;
    const found = new Set<string>();
    const stack = [...(this.kids.get(root) ?? [])];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      if (found.has(next)) continue;
      found.add(next);
      stack.push(...(this.kids.get(next) ?? []));
    }
    const result = [...found];
    this.descendantCache.set(root, result);
    return result;
  }

  private flatten(node: Node): Node[] {
    return [node, ...node.children.flatMap((child) => this.flatten(child))];
  }

  // ---- derived groups --------------------------------------------------------------------------------------

  /** "Left X" + "Right X" sibling collections give the bilateral group "X" (hand, foot, upper limb, lung...). */
  private bilateralGroups(siblings: readonly Node[], parentId: string | null): Node[] {
    const pairs = new Map<string, { label: string; left?: Node; right?: Node }>();
    for (const node of siblings) {
      const match = SIDED_NAME.exec(node.group.name);
      if (match === null || node.group.kind !== "collection") continue;
      const label = match[2] ?? "";
      const entry = pairs.get(label.toLowerCase()) ?? { label };
      if ((match[1] ?? "").toLowerCase() === "left") entry.left = node;
      else entry.right = node;
      pairs.set(label.toLowerCase(), entry);
    }
    const taken = new Set(siblings.map((node) => node.group.name.toLowerCase()));
    const derived: Node[] = [];
    for (const [key, { label, left, right }] of [...pairs].sort(([a], [b]) => compareText(a, b))) {
      if (left === undefined || right === undefined || taken.has(key)) continue;
      const name = label.charAt(0).toUpperCase() + label.slice(1);
      const id = this.uniqueId(parentId, name);
      const names = union([left.names, right.names]);
      const group: Group = {
        id,
        name,
        kind: "bilateral",
        aliases: [],
        children: [],
        includes: [left.group.id, right.group.id],
        members: [],
        total: names.size,
      };
      derived.push({ group, names, path: [...left.path.slice(0, -1), pathKey(name)], children: [] });
    }
    const nested = siblings.flatMap((node) => this.bilateralGroups(node.children, node.group.id));
    return [...derived, ...nested];
  }

  private curatedGroup(def: CuratedGroupDef, existing: readonly Node[]): Node {
    const refs = (def.includes ?? []).map((ref) => this.resolveRef(def.name, ref, existing));
    const own = this.namesForBaseNames(def.name, def.baseNames ?? []);
    const refNames = union(refs.map((ref) => ref.names));
    const names = union([refNames, own]);
    if (names.size === 0) throw new Error(`Curated group "${def.name}" has no members`);
    const id = this.uniqueId("curated", def.name);
    const group: Group = {
      id,
      name: def.name,
      kind: "curated",
      aliases: [...(def.aliases ?? [])],
      children: [],
      includes: refs.map((ref) => ref.group.id),
      members: [...own].filter((name) => !refNames.has(name)).sort(compareText),
      total: names.size,
    };
    return { group, names, path: [], children: [] };
  }

  private resolveRef(owner: string, ref: string, existing: readonly Node[]): Node {
    const wanted = ref.split("/").map(pathKey);
    const matches = existing.filter(
      (node) => node.group.kind !== "bilateral" && wanted.every((segment, index) => node.path[node.path.length - wanted.length + index] === segment),
    );
    if (matches.length !== 1) {
      throw new Error(`Curated group "${owner}": reference "${ref}" matches ${matches.length} groups (${matches.map((m) => m.group.id).join(", ")})`);
    }
    return matches[0] as Node;
  }

  private namesForBaseNames(owner: string, baseNames: readonly string[]): Set<string> {
    const wanted = new Set(baseNames);
    const found = new Set<string>();
    const seen = new Set<string>();
    for (const name of this.glb) {
      const base = name.replace(SIDE_SUFFIX, "");
      if (!wanted.has(base)) continue;
      found.add(name);
      seen.add(base);
    }
    const missing = baseNames.filter((base) => !seen.has(base));
    if (missing.length > 0) throw new Error(`Curated group "${owner}": no raw GLB name for ${missing.join(", ")}`);
    return found;
  }

  // ---- report ----------------------------------------------------------------------------------------------

  private stats(groups: readonly Group[], tree: readonly Node[]): GroupIndexData["stats"] {
    const grouped = union(tree.map((node) => node.names));
    const unmatched = [...this.considered].filter((name) => !this.glb.has(name)).sort(compareText);
    const helpers = unmatched.filter((name) => this.isHelper(name));
    const anatomical = unmatched.filter((name) => !this.isHelper(name));
    const byKind: Record<string, number> = {};
    for (const group of groups) byKind[group.kind] = (byKind[group.kind] ?? 0) + 1;
    return {
      groups: groups.length,
      byKind,
      modelMeshes: this.glb.size,
      modelMeshesGrouped: grouped.size,
      modelMeshesUngrouped: this.glb.size - grouped.size,
      referencedObjects: this.considered.size,
      matchedObjects: this.considered.size - unmatched.length,
      unmatchedObjects: {
        total: unmatched.length,
        helperOrLabel: helpers.length,
        anatomicalNotExported: anatomical.length,
        anatomicalSamples: anatomical.slice(0, MAX_UNMATCHED_SAMPLES),
      },
    };
  }

  private isHelper(name: string): boolean {
    const type = this.hierarchy.types[name];
    return type === undefined || !GEOMETRY_TYPES.has(type) || HELPER_SUFFIX.test(name);
  }
}

/**
 * Builds the group index from Z-Anatomy's extracted hierarchy. Members are kept only when they are an exact
 * name in the raw GLB catalog; everything else is counted in `stats.unmatchedObjects`. Deterministic: the same
 * inputs always give the same document.
 */
export function buildGroupIndex(
  hierarchy: ExtractedHierarchy,
  glbNames: ReadonlySet<string>,
  curated: readonly CuratedGroupDef[],
  modelLabel = "data/exported/z-anatomy-raw.glb",
): GroupIndexData {
  return new GroupBuilder(hierarchy, glbNames, modelLabel).build(curated);
}

/** Readable, stable serialisation (empty arrays are omitted; the loader restores them). */
export function serializeGroupIndex(index: GroupIndexData): string {
  const groups = index.groups.map((group) => {
    const entry: Record<string, unknown> = { id: group.id, name: group.name, kind: group.kind };
    if (group.aliases.length > 0) entry.aliases = group.aliases;
    if (group.children.length > 0) entry.children = group.children;
    if (group.includes.length > 0) entry.includes = group.includes;
    if (group.members.length > 0) entry.members = group.members;
    entry.total = group.total;
    return entry;
  });
  return `${JSON.stringify({ ...index, groups }, null, 1)}\n`;
}
