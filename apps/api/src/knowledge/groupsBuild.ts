import { z } from "zod";
import {
  GROUP_INDEX_VERSION,
  type AnatomyGroup,
  type GroupIndexData,
  type GroupKind,
  type GroupSource,
} from "./groupsIndex.js";

/** Shape of the JSON written by extract-hierarchy.py (exact raw Blender names). */
export const hierarchyDumpSchema = z.object({
  blend_file: z.string(),
  blender_version: z.string(),
  collections: z.array(
    z.object({
      name: z.string(),
      parents: z.array(z.string()),
      children: z.array(z.string()),
      objects: z.array(z.string()),
    }),
  ),
  objects: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      parent: z.string().nullable(),
      collections: z.array(z.string()),
    }),
  ),
});
export type HierarchyDump = z.infer<typeof hierarchyDumpSchema>;

/** Human-curated anatomical knowledge layered on top of the real hierarchy (data/knowledge/curated-groups.json). */
export const curatedGroupsSchema = z.object({
  groups: z
    .array(
      z.object({
        /** Same name as a real group = augment it; otherwise a new curated group. */
        name: z.string().min(1),
        aliases: z.array(z.string()).default([]),
        /** Raw names of real groups (collections / labels) whose members are included. */
        includeGroups: z.array(z.string()).default([]),
        /** Raw mesh names, or names without their .l/.r side suffix (both sides are taken). */
        includeMembers: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  /** Extra search terms for real groups, keyed by raw group name. */
  aliases: z.record(z.string(), z.array(z.string())).default({}),
});
export type CuratedGroups = z.infer<typeof curatedGroupsSchema>;

export interface BuildInput {
  hierarchy: HierarchyDump;
  /** Exact raw mesh names found in data/exported/z-anatomy-raw.glb. */
  glbNames: ReadonlySet<string>;
  curated?: CuratedGroups;
  glbFile: string;
}

const SIDE_SUFFIX = /\.(l|r)$/;
const LABEL_SUFFIX = ".g";
const GEOMETRY_TYPES = new Set(["MESH", "CURVE"]);

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compare);
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "group" : slug;
}

interface Node {
  name: string;
  kind: GroupKind;
  sources: Set<GroupSource>;
  parentName: string | null;
  childNames: Set<string>;
  direct: Set<string>;
  aliases: Set<string>;
}

function newNode(name: string, kind: GroupKind): Node {
  return {
    name,
    kind,
    sources: new Set(),
    parentName: null,
    childNames: new Set(),
    direct: new Set(),
    aliases: new Set(),
  };
}

function suffixOf(name: string): string {
  const match = /\.([A-Za-z]+)$/.exec(name);
  return match ? `.${match[1]}` : "(none)";
}

/** Deterministically builds the group index from the Blender hierarchy and the GLB name catalog. */
export function buildGroupIndex(input: BuildInput): GroupIndexData {
  const { hierarchy, glbNames } = input;
  const curated = input.curated ?? { groups: [], aliases: {} };

  const objectsByName = new Map(hierarchy.objects.map((object) => [object.name, object]));
  const childrenByParent = new Map<string, string[]>();
  for (const object of hierarchy.objects) {
    if (object.parent === null) continue;
    const siblings = childrenByParent.get(object.parent) ?? [];
    siblings.push(object.name);
    childrenByParent.set(object.parent, siblings);
  }

  const nodes = new Map<string, Node>();
  const unmatchedPairs = new Set<string>();
  const unmatchedObjects = new Set<string>();
  const unmatchedBySuffix = new Map<string, number>();

  const link = (node: Node, objectName: string, source: GroupSource): void => {
    const object = objectsByName.get(objectName);
    if (glbNames.has(objectName)) {
      node.direct.add(objectName);
      node.sources.add(source);
      return;
    }
    if (object === undefined || !GEOMETRY_TYPES.has(object.type)) return; // text labels are never exported
    const pair = `${node.name}\u0000${objectName}`;
    if (unmatchedPairs.has(pair)) return;
    unmatchedPairs.add(pair);
    unmatchedObjects.add(objectName);
    const suffix = suffixOf(objectName);
    unmatchedBySuffix.set(suffix, (unmatchedBySuffix.get(suffix) ?? 0) + 1);
  };

  // 1. Real collection tree.
  for (const collection of hierarchy.collections) {
    const node = newNode(collection.name, "collection");
    node.parentName = collection.parents[0] ?? null;
    for (const child of collection.children) node.childNames.add(child);
    nodes.set(collection.name, node);
    for (const objectName of collection.objects) link(node, objectName, "collection");
  }

  // 2. Label (.g) objects: parenting gives members of the named group; unknown labels become groups.
  const labels = hierarchy.objects
    .filter((object) => object.name.endsWith(LABEL_SUFFIX))
    .sort((a, b) => compare(a.name, b.name));
  const labelDescendants = (labelName: string): string[] => {
    const seen = new Set<string>([labelName]);
    const stack = [labelName];
    const found: string[] = [];
    while (stack.length > 0) {
      for (const child of childrenByParent.get(stack.pop() as string) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        found.push(child);
        stack.push(child);
      }
    }
    return found;
  };
  for (const label of labels) {
    const stem = label.name.slice(0, -LABEL_SUFFIX.length);
    if (stem === "") continue;
    let node = nodes.get(stem);
    if (node === undefined) {
      node = newNode(stem, "label");
      nodes.set(stem, node);
    }
    for (const objectName of labelDescendants(label.name)) link(node, objectName, "label");
    if (node.kind === "label") {
      let ancestor = label.parent;
      const guard = new Set<string>();
      while (ancestor !== null && !guard.has(ancestor)) {
        guard.add(ancestor);
        if (ancestor.endsWith(LABEL_SUFFIX) && ancestor.slice(0, -LABEL_SUFFIX.length) !== stem) {
          node.parentName = ancestor.slice(0, -LABEL_SUFFIX.length);
          break;
        }
        ancestor = objectsByName.get(ancestor)?.parent ?? null;
      }
    }
  }
  // Label-only nodes join their parent's child list (collections already declare theirs).
  for (const node of nodes.values()) {
    if (node.kind !== "label" || node.parentName === null) continue;
    const parent = nodes.get(node.parentName);
    if (parent === undefined) node.parentName = null;
    else parent.childNames.add(node.name);
  }

  // 3. Exact name stems: a group named like a mesh (minus .l/.r) owns that mesh.
  const namesByStem = new Map<string, string[]>();
  for (const glbName of glbNames) {
    const stem = glbName.replace(SIDE_SUFFIX, "");
    const bucket = namesByStem.get(stem) ?? [];
    bucket.push(glbName);
    namesByStem.set(stem, bucket);
  }
  for (const node of nodes.values()) {
    for (const glbName of namesByStem.get(node.name) ?? []) {
      node.direct.add(glbName);
      node.sources.add("name");
    }
  }

  // 4. Cycle-safe parent resolution and recursive membership.
  const parentOf = new Map<string, string | null>();
  for (const node of nodes.values()) {
    const parent = node.parentName === null ? undefined : nodes.get(node.parentName);
    parentOf.set(node.name, parent === undefined || parent === node ? null : parent.name);
  }
  for (const name of [...parentOf.keys()].sort(compare)) {
    const seen = new Set<string>([name]);
    let current = parentOf.get(name) ?? null;
    while (current !== null) {
      if (seen.has(current)) {
        parentOf.set(name, null); // break a cycle at the node that closes it
        break;
      }
      seen.add(current);
      current = parentOf.get(current) ?? null;
    }
  }
  const childrenOf = new Map<string, string[]>();
  for (const [name, parent] of parentOf) {
    if (parent === null) continue;
    const list = childrenOf.get(parent) ?? [];
    list.push(name);
    childrenOf.set(parent, list);
  }
  const memberCache = new Map<string, Set<string>>();
  const membersOf = (name: string): Set<string> => {
    const cached = memberCache.get(name);
    if (cached) return cached;
    const result = new Set(nodes.get(name)?.direct ?? []);
    memberCache.set(name, result);
    for (const child of childrenOf.get(name) ?? []) {
      for (const member of membersOf(child)) result.add(member);
    }
    return result;
  };
  const finalMembers = new Map<string, Set<string>>();
  for (const name of nodes.keys()) finalMembers.set(name, new Set(membersOf(name)));

  // 5. Curated knowledge: aliases, augmentations and new unions.
  for (const [groupName, aliases] of Object.entries(curated.aliases)) {
    const node = nodes.get(groupName);
    if (node === undefined) throw new Error(`Curated alias targets unknown group: ${groupName}`);
    for (const alias of aliases) node.aliases.add(alias);
  }
  const curatedNodes: Node[] = [];
  for (const entry of curated.groups) {
    let node = nodes.get(entry.name);
    const isNew = node === undefined;
    if (node === undefined) {
      node = newNode(entry.name, "curated");
      nodes.set(entry.name, node);
      finalMembers.set(entry.name, new Set());
      curatedNodes.push(node);
    }
    const members = finalMembers.get(node.name) as Set<string>;
    for (const groupName of entry.includeGroups) {
      const source = finalMembers.get(groupName);
      if (source === undefined) throw new Error(`Curated group "${entry.name}" includes unknown group: ${groupName}`);
      for (const member of source) members.add(member);
    }
    for (const memberName of entry.includeMembers) {
      const exact = glbNames.has(memberName) ? [memberName] : [];
      const resolved = exact.length > 0 ? exact : (namesByStem.get(memberName) ?? []);
      if (resolved.length === 0) {
        throw new Error(`Curated group "${entry.name}" includes a mesh missing from the GLB: ${memberName}`);
      }
      for (const member of resolved) members.add(member);
    }
    for (const alias of entry.aliases) node.aliases.add(alias);
    node.sources.add("curated");
    if (isNew) parentOf.set(node.name, null);
  }

  // 6. Prune empty groups; re-parent onto the nearest surviving ancestor.
  const kept = [...nodes.values()].filter((node) => (finalMembers.get(node.name)?.size ?? 0) > 0);
  const keptNames = new Set(kept.map((node) => node.name));
  const keptParent = (name: string): string | null => {
    let current = parentOf.get(name) ?? null;
    while (current !== null && !keptNames.has(current)) current = parentOf.get(current) ?? null;
    return current;
  };

  // 7. Deterministic ids (sorted by raw name) and output groups.
  const ordered = [...kept].sort((a, b) => compare(a.name, b.name));
  const idByName = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const node of ordered) {
    const base = slugify(node.name);
    let id = base;
    for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${base}-${suffix}`;
    usedIds.add(id);
    idByName.set(node.name, id);
  }
  const pathOf = (name: string): string[] => {
    const path: string[] = [];
    let current: string | null = name;
    while (current !== null) {
      path.unshift(current);
      current = keptParent(current);
    }
    return path;
  };
  const keptChildren = new Map<string, string[]>();
  for (const node of ordered) {
    const parent = keptParent(node.name);
    if (parent === null) continue;
    const list = keptChildren.get(parent) ?? [];
    list.push(node.name);
    keptChildren.set(parent, list);
  }

  const groups: AnatomyGroup[] = ordered.map((node) => {
    const parent = keptParent(node.name);
    return {
      id: idByName.get(node.name) as string,
      name: node.name,
      kind: node.kind,
      // Groups whose members are only inherited from child groups keep their structural origin.
      sources: node.sources.size > 0 ? ([...node.sources] as GroupSource[]).sort(compare) : [node.kind],
      path: pathOf(node.name),
      parent: parent === null ? null : (idByName.get(parent) as string),
      children: (keptChildren.get(node.name) ?? []).sort(compare).map((child) => idByName.get(child) as string),
      aliases: sortedUnique(node.aliases),
      members: sortedUnique(finalMembers.get(node.name) ?? []),
    };
  });

  const grouped = new Set<string>();
  for (const group of groups) for (const member of group.members) grouped.add(member);

  return {
    version: GROUP_INDEX_VERSION,
    source: {
      blendFile: hierarchy.blend_file,
      blenderVersion: hierarchy.blender_version,
      glbFile: input.glbFile,
    },
    stats: {
      groups: groups.length,
      glbMeshNames: glbNames.size,
      glbNamesInAnyGroup: grouped.size,
      glbNamesWithoutGroup: glbNames.size - grouped.size,
      unmatchedMembers: {
        memberships: unmatchedPairs.size,
        distinctObjects: unmatchedObjects.size,
        bySuffix: Object.fromEntries([...unmatchedBySuffix].sort((a, b) => compare(a[0], b[0]))),
      },
    },
    groups,
  };
}

/** One group per line keeps the committed JSON diffable and readable. */
export function serializeGroupIndex(data: GroupIndexData): string {
  const header = JSON.stringify({ version: data.version, source: data.source, stats: data.stats }, null, 2);
  const groupLines = data.groups.map((group) => `    ${JSON.stringify(group)}`).join(",\n");
  return `${header.slice(0, -2)},\n  "groups": [\n${groupLines}\n  ]\n}\n`;
}
