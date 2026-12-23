import { describe, expect, it } from "vitest";
import {
  buildGroupIndex,
  curatedGroupsSchema,
  hierarchyDumpSchema,
  serializeGroupIndex,
  slugify,
  type HierarchyDump,
} from "./groupsBuild.js";
import { parseGroupIndex } from "./groupsIndex.js";

type Obj = HierarchyDump["objects"][number];
type Col = HierarchyDump["collections"][number];

const obj = (name: string, type: string, parent: string | null = null, collections: string[] = []): Obj => ({
  name,
  type,
  parent,
  collections,
});
const col = (name: string, parents: string[], children: string[], objects: string[]): Col => ({
  name,
  parents,
  children,
  objects,
});

const HIERARCHY: HierarchyDump = {
  blend_file: "Fixture.blend",
  blender_version: "0.0.0",
  collections: [
    col("1: Skeletal system", [], ["Cranium", "Empty", "Tibia"], ["Femur.l", "Femur.r", "Helper.j"]),
    col("Cranium", ["1: Skeletal system"], [], ["Frontal bone", "Skull helper.j"]),
    col("Empty", ["1: Skeletal system"], [], ["Label text.t"]),
    col("Tibia", ["1: Skeletal system"], [], []),
  ],
  objects: [
    obj("Femur.l", "MESH"),
    obj("Femur.r", "MESH"),
    obj("Helper.j", "MESH"),
    obj("Frontal bone", "MESH"),
    obj("Skull helper.j", "MESH"),
    obj("Label text.t", "FONT"),
    obj("Tibia.l", "MESH"),
    obj("Tibia.r", "MESH"),
    obj("Mandible", "MESH"),
    obj("Heart.g", "FONT"),
    obj("Left ventricle", "MESH", "Heart.g"),
    obj("Valve.g", "FONT", "Heart.g"),
    obj("Leaflet", "MESH", "Valve.g"),
  ],
};

const GLB_NAMES = new Set([
  "Femur.l",
  "Femur.r",
  "Frontal bone",
  "Left ventricle",
  "Leaflet",
  "Mandible",
  "Tibia.l",
  "Tibia.r",
]);

const build = (extra: Partial<Parameters<typeof buildGroupIndex>[0]> = {}) =>
  buildGroupIndex({ hierarchy: HIERARCHY, glbNames: GLB_NAMES, glbFile: "fixture.glb", ...extra });

const byName = (data: ReturnType<typeof build>, name: string) => data.groups.find((group) => group.name === name);

describe("buildGroupIndex", () => {
  it("builds recursive collection groups from exact raw names", () => {
    const data = build();
    const root = byName(data, "1: Skeletal system");
    expect(root?.id).toBe("1-skeletal-system");
    expect(root?.kind).toBe("collection");
    expect(root?.members).toEqual(["Femur.l", "Femur.r", "Frontal bone", "Tibia.l", "Tibia.r"]);
    const cranium = byName(data, "Cranium");
    expect(cranium).toMatchObject({ members: ["Frontal bone"], parent: "1-skeletal-system" });
    expect(root?.children).toEqual(expect.arrayContaining(["cranium", "tibia"]));
  });

  it("derives label (.g) groups from object parenting, nested recursively", () => {
    const data = build();
    expect(byName(data, "Heart")).toMatchObject({
      kind: "label",
      sources: ["label"],
      members: ["Leaflet", "Left ventricle"],
      path: ["Heart"],
    });
    expect(byName(data, "Valve")).toMatchObject({ members: ["Leaflet"], parent: "heart", path: ["Heart", "Valve"] });
  });

  it("lets a group named like a mesh own both sides of that mesh", () => {
    const tibia = byName(build(), "Tibia");
    expect(tibia?.sources).toEqual(["name"]);
    expect(tibia?.members).toEqual(["Tibia.l", "Tibia.r"]);
  });

  it("prunes groups with no exportable member and never lists text labels", () => {
    const names = build().groups.map((group) => group.name);
    expect(names).not.toContain("Empty");
    expect(names).not.toContain("Label text");
  });

  it("reports blend mesh objects that are not in the GLB instead of listing them", () => {
    const data = build();
    expect(data.stats.unmatchedMembers).toEqual({ memberships: 2, distinctObjects: 2, bySuffix: { ".j": 2 } });
    for (const group of data.groups) {
      expect(group.members.every((member) => GLB_NAMES.has(member))).toBe(true);
    }
  });

  it("counts GLB meshes that no group covers", () => {
    const data = build();
    expect(data.stats).toMatchObject({ glbMeshNames: 8, glbNamesInAnyGroup: 7, glbNamesWithoutGroup: 1 });
  });

  it("re-parents onto the nearest surviving ancestor when a middle group is pruned", () => {
    const hierarchy: HierarchyDump = {
      ...HIERARCHY,
      collections: [
        col("Top", [], ["Mid"], ["Femur.l"]),
        col("Mid", ["Top"], ["Leafy"], []),
        col("Leafy", ["Mid"], [], ["Femur.r"]),
      ],
    };
    const data = build({ hierarchy });
    expect(byName(data, "Mid")?.members).toEqual(["Femur.r"]); // inherits from its child, so it survives
    const noMid = build({
      hierarchy: { ...hierarchy, collections: [hierarchy.collections[0] as Col, { ...(hierarchy.collections[2] as Col), parents: ["Gone"] }] },
    });
    expect(byName(noMid, "Leafy")).toMatchObject({ parent: null, path: ["Leafy"] });
  });

  it("survives parent cycles and keeps members", () => {
    const hierarchy: HierarchyDump = {
      ...HIERARCHY,
      collections: [col("X", ["Y"], ["Y"], ["Femur.l"]), col("Y", ["X"], ["X"], ["Femur.r"])],
    };
    const data = build({ hierarchy });
    const x = byName(data, "X");
    const y = byName(data, "Y");
    expect(x?.parent === null || y?.parent === null).toBe(true);
    expect(new Set([...(x?.members ?? []), ...(y?.members ?? [])])).toEqual(new Set(["Femur.l", "Femur.r"]));
  });

  it("is deterministic regardless of input order", () => {
    const shuffled: HierarchyDump = {
      ...HIERARCHY,
      collections: [...HIERARCHY.collections].reverse().map((c) => ({ ...c, objects: [...c.objects].reverse() })),
      objects: [...HIERARCHY.objects].reverse(),
    };
    const a = serializeGroupIndex(build());
    const b = serializeGroupIndex(build({ hierarchy: shuffled, glbNames: new Set([...GLB_NAMES].reverse()) }));
    expect(b).toBe(a);
  });

  it("gives colliding slugs distinct ids", () => {
    const hierarchy: HierarchyDump = {
      ...HIERARCHY,
      collections: [col("Arm (left)", [], [], ["Femur.l"]), col("Arm left", [], [], ["Femur.r"])],
    };
    const ids = build({ hierarchy }).groups.map((group) => group.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("slugifies raw names", () => {
    expect(slugify("5: Cardiovascular system")).toBe("5-cardiovascular-system");
    expect(slugify("Genital systems'")).toBe("genital-systems");
    expect(slugify("!!!")).toBe("group");
  });
});

describe("curated knowledge", () => {
  it("adds aliases to real groups", () => {
    const curated = curatedGroupsSchema.parse({ aliases: { Heart: ["cardiac organ"] } });
    expect(byName(build({ curated }), "Heart")?.aliases).toEqual(["cardiac organ"]);
  });

  it("creates curated unions from groups, exact names and side-less stems", () => {
    const curated = curatedGroupsSchema.parse({
      groups: [{ name: "Lower bones", aliases: ["legs"], includeGroups: ["Cranium"], includeMembers: ["Mandible", "Tibia"] }],
    });
    const data = build({ curated });
    expect(byName(data, "Lower bones")).toMatchObject({
      kind: "curated",
      sources: ["curated"],
      parent: null,
      aliases: ["legs"],
      members: ["Frontal bone", "Mandible", "Tibia.l", "Tibia.r"],
    });
    expect(data.stats.glbNamesWithoutGroup).toBe(0);
  });

  it("augments a real group when the name matches", () => {
    const curated = curatedGroupsSchema.parse({ groups: [{ name: "Cranium", includeMembers: ["Mandible"] }] });
    const cranium = byName(build({ curated }), "Cranium");
    expect(cranium?.kind).toBe("collection");
    expect(cranium?.members).toEqual(["Frontal bone", "Mandible"]);
    expect(cranium?.sources).toContain("curated");
  });

  it("fails loudly on unknown groups or meshes", () => {
    expect(() => build({ curated: curatedGroupsSchema.parse({ aliases: { Nope: ["x"] } }) })).toThrow(/unknown group/);
    expect(() =>
      build({ curated: curatedGroupsSchema.parse({ groups: [{ name: "A", includeGroups: ["Nope"] }] }) }),
    ).toThrow(/unknown group/);
    expect(() =>
      build({ curated: curatedGroupsSchema.parse({ groups: [{ name: "A", includeMembers: ["Nope"] }] }) }),
    ).toThrow(/missing from the GLB/);
  });
});

describe("serializeGroupIndex", () => {
  it("round-trips through the strict parser with one group per line", () => {
    const data = build();
    const text = serializeGroupIndex(data);
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toEqual(data);
    expect(text.split("\n").filter((line) => line.startsWith('    {"id"')).length).toBe(data.groups.length);
    expect(parseGroupIndex(JSON.parse(text)).size).toBe(data.groups.length);
  });

  it("validates dump input shape", () => {
    expect(() => hierarchyDumpSchema.parse({ collections: [] })).toThrow();
  });
});
