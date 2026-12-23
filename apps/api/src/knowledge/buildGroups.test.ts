import { describe, expect, it } from "vitest";
import {
  baseOfObjectName,
  buildGroupData,
  groupIdOf,
  groupKey,
  parseGroupData,
  parseHierarchyDump,
  serializeGroupData,
  type HierarchyDump,
} from "./buildGroups.js";

const DUMP: HierarchyDump = parseHierarchyDump({
  roots: [
    {
      name: "Bonus collection",
      objects: [],
      children: [
        {
          name: "Cardiovascular system",
          objects: [],
          children: [{ name: "Heart", objects: ["Apex of heart"], children: [{ name: "Empty child", objects: [], children: [] }] }],
        },
        { name: "Urinary system", objects: [], children: [{ name: "Kidney", objects: [], children: [] }] },
      ],
    },
    {
      name: "Main divisions",
      objects: [],
      children: [
        { name: "Left hand", objects: ["Lunate.l"], children: [] },
        { name: "Right hand", objects: ["Lunate.r"], children: [] },
        { name: "Left foot", objects: ["Talus.l"], children: [] },
        { name: "Trunk", objects: ["Sacrum", "Ghost.el"], children: [] },
      ],
    },
  ],
  objects: [
    ["Heart.g", "FONT", "Cardiovascular system.g"],
    ["Left atrium", "MESH", "Heart.g"],
    ["Right atrium", "MESH", "Heart.g"],
    ["Left atrium.j", "MESH", "Left atrium"],
    ["Apex of heart", "MESH", null],
    ["Kidney.l", "MESH", "Urinary system.g"],
    ["Kidney.r", "MESH", "Urinary system.g"],
    ["Urinary system.g", "FONT", null],
    ["Cardiovascular system.g", "FONT", null],
    ["Lunate.l", "MESH", null],
    ["Lunate.r", "MESH", null],
    ["Talus.l", "MESH", null],
    ["Sacrum", "MESH", null],
    ["Ghost.el", "MESH", null],
  ],
});

const GLB = new Set([
  "Apex of heart",
  "Left atrium",
  "Right atrium",
  "Kidney.l",
  "Kidney.r",
  "Lunate.l",
  "Lunate.r",
  "Talus.l",
  "Sacrum",
]);

describe("name helpers", () => {
  it("strips Z-Anatomy suffixes and builds merge keys", () => {
    expect(baseOfObjectName("Heart.g")).toBe("Heart");
    expect(baseOfObjectName("Kidney.l")).toBe("Kidney");
    expect(baseOfObjectName("Biceps.el")).toBe("Biceps");
    expect(baseOfObjectName("Femur")).toBe("Femur");
    expect(groupKey("Genital systems'")).toBe("genital systems");
    expect(groupIdOf(groupKey("Cranial nerves"))).toBe("cranial-nerves");
  });
});

describe("buildGroupData", () => {
  const data = buildGroupData(DUMP, GLB);
  const byId = new Map(data.groups.map((group) => [group.id, group]));

  it("merges the collection and the parent object of the same name", () => {
    expect(byId.get("heart")).toMatchObject({
      name: "Heart",
      sources: ["collection", "parent-object"],
      members: ["Apex of heart", "Left atrium", "Right atrium"],
      parents: ["cardiovascular-system"],
    });
  });

  it("only keeps members that are exact GLB names and counts the rest", () => {
    for (const group of data.groups) for (const member of group.members) expect(GLB.has(member)).toBe(true);
    expect(byId.get("heart")?.members).not.toContain("Left atrium.j");
    expect(data.stats).toMatchObject({
      glbMeshes: 9,
      matchedMembers: 9,
      unmatchedMembers: 2,
      unmatchedHelperMembers: 1,
      unmatchedOtherMembers: 1,
      unmatchedOtherSample: ["Ghost.el"],
      glbMeshesInNoGroup: 0,
    });
  });

  it("gives a group the objects that carry its own name", () => {
    expect(byId.get("kidney")).toMatchObject({ sources: ["collection", "own-name"], members: ["Kidney.l", "Kidney.r"] });
  });

  it("builds bilateral groups only when both sides exist", () => {
    expect(byId.get("hand")).toMatchObject({
      name: "Hand",
      sources: ["bilateral"],
      members: ["Lunate.l", "Lunate.r"],
      children: ["left-hand", "right-hand"],
    });
    expect(byId.has("foot")).toBe(false);
    expect(byId.get("left-foot")?.members).toEqual(["Talus.l"]);
  });

  it("drops groups without members and skips them in the parent links", () => {
    expect(byId.has("empty-child")).toBe(false);
    expect(byId.has("bonus-collection")).toBe(false);
    expect(byId.get("cardiovascular-system")?.parents).toEqual([]);
    expect(byId.get("cardiovascular-system")?.children).toEqual(["heart"]);
    expect(data.stats.groupsWithoutMembers).toBeGreaterThan(0);
  });

  it("never cycles when the two hierarchies disagree", () => {
    const cyclic = parseHierarchyDump({
      roots: [
        { name: "A", objects: ["x"], children: [{ name: "B", objects: [], children: [] }] },
      ],
      objects: [
        ["B.g", "FONT", "A.g"],
        ["A.g", "FONT", "B.g"],
        ["x", "MESH", "B.g"],
      ],
    });
    const result = buildGroupData(cyclic, new Set(["x"]));
    expect(result.stats.droppedCycleEdges).toBeGreaterThan(0);
    for (const group of result.groups) expect(group.parents).not.toContain(group.id);
  });

  it("is deterministic and its serialisation validates and round-trips", () => {
    const again = buildGroupData(DUMP, GLB);
    expect(serializeGroupData(again)).toBe(serializeGroupData(data));
    const text = serializeGroupData(data);
    expect(parseGroupData(JSON.parse(text))).toEqual(data);
  });
});

describe("parseGroupData", () => {
  const valid = buildGroupData(DUMP, GLB);

  it("rejects duplicate ids and links to unknown groups", () => {
    const first = valid.groups[0];
    if (first === undefined) throw new Error("fixture has no group");
    expect(() => parseGroupData({ ...valid, groups: [first, first] })).toThrow(/duplicate/);
    expect(() => parseGroupData({ ...valid, groups: [{ ...first, parents: ["nowhere"] }] })).toThrow(/unknown group/);
  });

  it("rejects an empty member list and a wrong version", () => {
    const first = valid.groups[0];
    if (first === undefined) throw new Error("fixture has no group");
    expect(() => parseGroupData({ ...valid, groups: [{ ...first, members: [] }] })).toThrow();
    expect(() => parseGroupData({ ...valid, version: 2 })).toThrow();
  });
});
