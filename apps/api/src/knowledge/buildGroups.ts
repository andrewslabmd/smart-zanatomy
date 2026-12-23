/**
 * Builds the anatomical group index from a dump of Z-Anatomy's own hierarchy (see dumpCollections.py).
 *
 * Z-Anatomy keeps its hierarchy in two places, and both are used:
 *  - the Blender collections ("Heart", "Cranial nerves", "Urinary system", ...), and
 *  - the parent chain of the ".g" group objects and of structures that own sub-structures ("Heart.g" owns
 *    the chambers, "Liver" owns its segments, "Rotator cuff muscles.g" owns the four muscles).
 * Groups of the same name coming from both are merged, the members being the union. A group also takes the
 * objects that carry its own name ("Kidney" owns "Kidney.l" and "Kidney.r"), and two groups that only differ
 * by a leading "Left" / "Right" give a bilateral group ("Left hand" + "Right hand" -> "Hand").
 *
 * Members are always exact raw GLB node names. A dumped name that is not a node of the GLB (helper objects
 * such as ".j" joins, ".t" labels, curves the export skipped) is counted as unmatched and left out.
 * Everything here is deterministic: the same dump and the same GLB names give byte-identical data.
 */
import { z } from "zod";
import { compareStrings, wordsOf } from "./aliasText.js";

export interface DumpCollection {
  name: string;
  objects: string[];
  children: DumpCollection[];
}

const dumpCollectionSchema: z.ZodType<DumpCollection> = z.lazy(() =>
  z.object({
    name: z.string(),
    objects: z.array(z.string()),
    children: z.array(dumpCollectionSchema),
  }),
);

const hierarchyDumpSchema = z.object({
  blender_version: z.string().optional(),
  roots: z.array(dumpCollectionSchema),
  objects: z.array(z.tuple([z.string(), z.string(), z.string().nullable()])),
});

export type HierarchyDump = z.infer<typeof hierarchyDumpSchema>;

export function parseHierarchyDump(raw: unknown): HierarchyDump {
  return hierarchyDumpSchema.parse(raw);
}

export const GROUP_DATA_VERSION = 1;

export type GroupSource = "collection" | "parent-object" | "own-name" | "bilateral";

export interface Group {
  /** Stable slug of the name. */
  id: string;
  /** The name as Z-Anatomy spells it (collection name or group object name without its suffix). */
  name: string;
  sources: GroupSource[];
  /** Nearest enclosing groups (groups without members are skipped over). */
  parents: string[];
  children: string[];
  /** Exact raw GLB node names, recursive over the sub-groups, sorted. */
  members: string[];
}

export interface GroupStats {
  /** Distinct object names the hierarchy puts in some group. */
  sourceMembers: number;
  matchedMembers: number;
  unmatchedMembers: number;
  /** Unmatched names carrying a Z-Anatomy helper suffix (.j .i .t .s .st .g): never exported to the GLB. */
  unmatchedHelperMembers: number;
  /** Unmatched names without a helper suffix (e.g. curves the export left out), with a sample of them. */
  unmatchedOtherMembers: number;
  unmatchedOtherSample: string[];
  glbMeshes: number;
  glbMeshesInNoGroup: number;
  groupsBuilt: number;
  groupsWithoutMembers: number;
  droppedCycleEdges: number;
}

export interface GroupData {
  version: typeof GROUP_DATA_VERSION;
  source: string;
  stats: GroupStats;
  groups: Group[];
}

const groupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  sources: z.array(z.enum(["collection", "parent-object", "own-name", "bilateral"])),
  parents: z.array(z.string()),
  children: z.array(z.string()),
  members: z.array(z.string()).min(1),
});

const groupDataSchema = z
  .object({
    version: z.literal(GROUP_DATA_VERSION),
    source: z.string(),
    stats: z.object({
      sourceMembers: z.number().int(),
      matchedMembers: z.number().int(),
      unmatchedMembers: z.number().int(),
      unmatchedHelperMembers: z.number().int(),
      unmatchedOtherMembers: z.number().int(),
      unmatchedOtherSample: z.array(z.string()),
      glbMeshes: z.number().int(),
      glbMeshesInNoGroup: z.number().int(),
      groupsBuilt: z.number().int(),
      groupsWithoutMembers: z.number().int(),
      droppedCycleEdges: z.number().int(),
    }),
    groups: z.array(groupSchema),
  })
  .superRefine((data, context) => {
    const ids = new Set<string>();
    for (const group of data.groups) {
      if (ids.has(group.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate group id "${group.id}"` });
      ids.add(group.id);
    }
    for (const group of data.groups) {
      for (const link of [...group.parents, ...group.children]) {
        if (!ids.has(link)) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: `group "${group.id}" links to unknown group "${link}"` });
        }
      }
    }
  });

/** Validates generated group data (a malformed file is an error, never silently ignored). */
export function parseGroupData(raw: unknown): GroupData {
  return groupDataSchema.parse(raw);
}

/** Collections that only wrap the real hierarchy: their children become roots and they are not groups. */
const CONTAINER_COLLECTIONS: ReadonlySet<string> = new Set(["bonus collection"]);
const HELPER_SUFFIX = /\.(g|j|i|t|s|st)$/;
const STRIPPED_SUFFIX = /\.(g|j|i|t|s|st|l|r|ol|or|el|er)$/;
const SIDE_PREFIX = /^(left|right) (.+)$/;
const SIDE_WORD_PREFIX = /^(left|right) /i;
const UNMATCHED_SAMPLE_SIZE = 25;
const GEOMETRY_TYPES: ReadonlySet<string> = new Set(["MESH", "CURVE"]);

/** Merge key of a name: accent-free lower-case words, so "Genital systems'" and "genital systems" are one. */
export function groupKey(name: string): string {
  return wordsOf(name).join(" ");
}

export function groupIdOf(key: string): string {
  return key.replaceAll(" ", "-");
}

/** The name of an object without its Z-Anatomy suffix (".g" group, ".j" join, ".l" / ".r" side, ...). */
export function baseOfObjectName(name: string): string {
  return name.replace(STRIPPED_SUFFIX, "");
}

class Node {
  readonly sources = new Set<GroupSource>();
  readonly names = new Set<string>();
  readonly rawMembers = new Set<string>();
  readonly parents = new Set<string>();
  readonly children = new Set<string>();
  constructor(readonly key: string) {}
}

class Graph {
  readonly nodes = new Map<string, Node>();
  droppedCycleEdges = 0;

  node(name: string, source: GroupSource): Node | null {
    const key = groupKey(name);
    if (key.length === 0) return null;
    let node = this.nodes.get(key);
    if (node === undefined) {
      node = new Node(key);
      this.nodes.set(key, node);
    }
    node.sources.add(source);
    node.names.add(name);
    return node;
  }

  private reaches(from: string, target: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const key = stack.pop() as string;
      if (key === target) return true;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const child of this.nodes.get(key)?.children ?? []) stack.push(child);
    }
    return false;
  }

  /** Adds parent -> child unless it would close a cycle (merging two hierarchies can contradict itself). */
  link(parent: Node, child: Node): void {
    if (parent.key === child.key || parent.children.has(child.key)) return;
    if (this.reaches(child.key, parent.key)) {
      this.droppedCycleEdges += 1;
      return;
    }
    parent.children.add(child.key);
    child.parents.add(parent.key);
  }
}

function collectionMembers(collection: DumpCollection, graph: Graph, parent: Node | null): Set<string> {
  const isContainer = CONTAINER_COLLECTIONS.has(groupKey(collection.name));
  const node = isContainer ? null : graph.node(collection.name, "collection");
  const members = new Set(collection.objects);
  const enclosing = node ?? parent;
  for (const child of collection.children) {
    for (const name of collectionMembers(child, graph, enclosing)) members.add(name);
  }
  if (node !== null) {
    for (const name of members) node.rawMembers.add(name);
    if (parent !== null) graph.link(parent, node);
  }
  return members;
}

interface ObjectIndex {
  type: Map<string, string>;
  parent: Map<string, string | null>;
  children: Map<string, string[]>;
}

function indexObjects(dump: HierarchyDump): ObjectIndex {
  const type = new Map<string, string>();
  const parent = new Map<string, string | null>();
  const children = new Map<string, string[]>();
  for (const [name, objectType, parentName] of dump.objects) {
    type.set(name, objectType);
    parent.set(name, parentName);
    if (parentName !== null) {
      const list = children.get(parentName) ?? [];
      list.push(name);
      children.set(parentName, list);
    }
  }
  return { type, parent, children };
}

function isGeometry(index: ObjectIndex, name: string): boolean {
  return GEOMETRY_TYPES.has(index.type.get(name) ?? "");
}

/** Every geometry object below `name` in the parent chain (cycle safe). */
function geometryBelow(index: ObjectIndex, name: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>([name]);
  const stack = [...(index.children.get(name) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    if (isGeometry(index, current)) found.push(current);
    stack.push(...(index.children.get(current) ?? []));
  }
  return found;
}

/** An object is a group when it is a ".g" object or a structure that owns other structures. */
function isGroupObject(index: ObjectIndex, name: string): boolean {
  if (name.endsWith(".g")) return true;
  return isGeometry(index, name) && geometryBelow(index, name).length > 0;
}

/** Nearest ancestor of an object that is itself a group object. */
function enclosingGroupObject(index: ObjectIndex, name: string): string | null {
  const seen = new Set<string>([name]);
  let current = index.parent.get(name) ?? null;
  while (current !== null && !seen.has(current)) {
    if (isGroupObject(index, current)) return current;
    seen.add(current);
    current = index.parent.get(current) ?? null;
  }
  return null;
}

function addObjectGroups(index: ObjectIndex, graph: Graph): void {
  const groupObjects = [...index.type.keys()].filter((name) => isGroupObject(index, name)).sort(compareStrings);
  for (const name of groupObjects) {
    const node = graph.node(baseOfObjectName(name), "parent-object");
    if (node === null) continue;
    if (isGeometry(index, name)) node.rawMembers.add(name);
    for (const member of geometryBelow(index, name)) node.rawMembers.add(member);
    const enclosing = enclosingGroupObject(index, name);
    const parent = enclosing === null ? null : graph.node(baseOfObjectName(enclosing), "parent-object");
    if (parent !== null) graph.link(parent, node);
  }
}

/** Objects that carry a group's own name belong to it ("Kidney" -> "Kidney.l", "Kidney.r"). */
function addOwnNameMembers(index: ObjectIndex, graph: Graph): void {
  const byBase = new Map<string, string[]>();
  for (const name of index.type.keys()) {
    if (!isGeometry(index, name)) continue;
    const key = groupKey(baseOfObjectName(name));
    const list = byBase.get(key) ?? [];
    list.push(name);
    byBase.set(key, list);
  }
  for (const node of graph.nodes.values()) {
    const own = byBase.get(node.key);
    if (own === undefined) continue;
    const before = node.rawMembers.size;
    for (const name of own) node.rawMembers.add(name);
    if (node.rawMembers.size > before) node.sources.add("own-name");
  }
}

/** "Left X" + "Right X" -> a bilateral group "X" (only when both sides exist). */
function addBilateralGroups(graph: Graph): void {
  const sides = new Map<string, Map<string, Node>>();
  for (const node of graph.nodes.values()) {
    const match = SIDE_PREFIX.exec(node.key);
    if (match === null || node.rawMembers.size === 0) continue;
    const side = match[1] as string;
    const rest = match[2] as string;
    const bySide = sides.get(rest) ?? new Map<string, Node>();
    bySide.set(side, node);
    sides.set(rest, bySide);
  }
  for (const rest of [...sides.keys()].sort(compareStrings)) {
    const bySide = sides.get(rest) as Map<string, Node>;
    const left = bySide.get("left");
    const right = bySide.get("right");
    if (left === undefined || right === undefined) continue;
    const stripped = [...left.names].sort(compareStrings)[0]?.replace(SIDE_WORD_PREFIX, "") ?? rest;
    const name = `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}`;
    const composite = graph.node(name, "bilateral");
    if (composite === null) continue;
    for (const side of [left, right]) {
      for (const member of side.rawMembers) composite.rawMembers.add(member);
      graph.link(composite, side);
    }
  }
}

function chooseName(node: Node): string {
  return [...node.names].sort(compareStrings)[0] as string;
}

/** Nearest kept groups above a node, skipping groups that ended up without members. */
function keptAncestors(graph: Graph, node: Node, kept: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const stack = [...node.parents];
  while (stack.length > 0) {
    const key = stack.pop() as string;
    if (seen.has(key)) continue;
    seen.add(key);
    if (kept.has(key)) found.add(key);
    else stack.push(...(graph.nodes.get(key)?.parents ?? []));
  }
  return [...found];
}

export interface BuildGroupsOptions {
  /** Description stored in the data (what the groups were read from). */
  source?: string;
}

export function buildGroupData(dump: HierarchyDump, glbNames: ReadonlySet<string>, options: BuildGroupsOptions = {}): GroupData {
  const graph = new Graph();
  const index = indexObjects(dump);
  for (const root of dump.roots) collectionMembers(root, graph, null);
  addObjectGroups(index, graph);
  addOwnNameMembers(index, graph);
  addBilateralGroups(graph);

  const sourceMembers = new Set<string>();
  const matchedMembers = new Set<string>();
  const members = new Map<string, string[]>();
  for (const node of graph.nodes.values()) {
    for (const name of node.rawMembers) sourceMembers.add(name);
    const valid = [...node.rawMembers].filter((name) => glbNames.has(name)).sort(compareStrings);
    for (const name of valid) matchedMembers.add(name);
    members.set(node.key, valid);
  }
  const kept = new Set([...members.entries()].filter(([, list]) => list.length > 0).map(([key]) => key));
  const keys = [...kept].sort(compareStrings);

  const groups: Group[] = keys.map((key) => {
    const node = graph.nodes.get(key) as Node;
    return {
      id: groupIdOf(key),
      name: chooseName(node),
      sources: [...node.sources].sort(compareStrings),
      parents: keptAncestors(graph, node, kept).map(groupIdOf).sort(compareStrings),
      children: [],
      members: members.get(key) as string[],
    };
  });
  const byId = new Map(groups.map((group) => [group.id, group]));
  for (const group of groups) {
    for (const parent of group.parents) byId.get(parent)?.children.push(group.id);
  }
  for (const group of groups) group.children.sort(compareStrings);

  const unmatched = [...sourceMembers].filter((name) => !glbNames.has(name)).sort(compareStrings);
  const unmatchedOther = unmatched.filter((name) => !HELPER_SUFFIX.test(name));
  return {
    version: GROUP_DATA_VERSION,
    source: options.source ?? "Z-Anatomy Startup.blend: collections and parent chains of the .g group objects",
    stats: {
      sourceMembers: sourceMembers.size,
      matchedMembers: matchedMembers.size,
      unmatchedMembers: unmatched.length,
      unmatchedHelperMembers: unmatched.length - unmatchedOther.length,
      unmatchedOtherMembers: unmatchedOther.length,
      unmatchedOtherSample: unmatchedOther.slice(0, UNMATCHED_SAMPLE_SIZE),
      glbMeshes: glbNames.size,
      glbMeshesInNoGroup: [...glbNames].filter((name) => !matchedMembers.has(name)).length,
      groupsBuilt: graph.nodes.size,
      groupsWithoutMembers: graph.nodes.size - kept.size,
      droppedCycleEdges: graph.droppedCycleEdges,
    },
    groups,
  };
}

/** One group per line: readable, and a small change in the model gives a small diff. */
export function serializeGroupData(data: GroupData): string {
  const { groups, ...head } = data;
  const headText = JSON.stringify(head, null, 1).replace(/\n}$/, "");
  const lines = groups.map((group) => JSON.stringify(group));
  return `${headText},\n "groups": [\n${lines.join(",\n")}\n ]\n}\n`;
}
