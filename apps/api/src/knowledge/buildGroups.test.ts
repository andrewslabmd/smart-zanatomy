import { describe, expect, it } from "vitest";
import { buildGroupIndex, serializeGroupIndex, type ExtractedHierarchy } from "./buildGroups.js";
import type { CuratedGroupDef } from "./curatedGroups.js";
import { parseGroupIndex } from "./groupIndex.js";

const hierarchy: ExtractedHierarchy = {
  blender_version: "test",
  root_objects: [],
  collections: [
    { name: "4: Muscular system", objects: ["Rectus femoris muscle.l", "Rectus femoris muscle.r", "Muscular label"], children: [] },
    {
      name: "Bonus collection",
      objects: ["Loose object"],
      children: [
        {
          name: "Muscular system",
          objects: [],
          children: [
            {
              name: "Muscles of lower limb",
              objects: ["Rectus femoris muscle.l", "Rectus femoris muscle.r", "Vastus lateralis muscle.l", "Vastus lateralis muscle.r"],
              children: [{ name: "Empty child", objects: ["Missing mesh"], children: [] }],
            },
          ],
        },
        {
          name: "Regions of human body",
          objects: [],
          children: [
            { name: "Left hand", objects: ["Scaphoid bone.l", "Hand ligament.l"], children: [] },
            { name: "Right hand", objects: ["Scaphoid bone.r"], children: [] },
            { name: "Left foot", objects: ["Talus.l"], children: [] },
          ],
        },
        { name: "Heart'", objects: ["Left ventricle"], children: [] },
      ],
    },
  ],
  parents: { "Aorta": "Heart'.g", "Papillary muscle": "Heart.g", "Heart.g.child": "Heart.g", "Left atrium": "Heart.g" },
  types: {
    "Rectus femoris muscle.l": "MESH",
    "Rectus femoris muscle.r": "MESH",
    "Vastus lateralis muscle.l": "MESH",
    "Vastus lateralis muscle.r": "MESH",
    "Scaphoid bone.l": "MESH",
    "Scaphoid bone.r": "MESH",
    "Talus.l": "MESH",
    "Hand ligament.l": "MESH",
    "Left ventricle": "MESH",
    "Left atrium": "MESH",
    "Papillary muscle": "MESH",
    "Missing mesh": "MESH",
    "Muscular label": "FONT",
    "Loose object": "MESH",
    "Heart.g": "EMPTY",
  },
};

const glb = new Set([
  "Rectus femoris muscle.l",
  "Rectus femoris muscle.r",
  "Vastus lateralis muscle.l",
  "Vastus lateralis muscle.r",
  "Scaphoid bone.l",
  "Scaphoid bone.r",
  "Talus.l",
  "Left ventricle",
  "Left atrium",
  "Papillary muscle",
  "Vastus medialis muscle.l",
  "Vastus medialis muscle.r",
]);

const curated: CuratedGroupDef[] = [
  { name: "Quadriceps", aliases: ["quads"], baseNames: ["Rectus femoris muscle", "Vastus lateralis muscle", "Vastus medialis muscle"] },
  { name: "Leg muscles", includes: ["Muscles of lower limb"], baseNames: ["Vastus medialis muscle"] },
];

describe("buildGroupIndex", () => {
  const data = buildGroupIndex(hierarchy, glb, curated);
  const index = parseGroupIndex(data);

  it("keeps only exact raw GLB names as members", () => {
    expect(index.validate(glb).unmatched).toEqual([]);
    for (const group of index.groups) for (const name of index.members(group.id)) expect(glb.has(name)).toBe(true);
  });

  it("nests the Bonus collection hierarchy as roots and numbers systems apart", () => {
    expect(index.get("system/muscular-system")).toMatchObject({ kind: "system", name: "Muscular system" });
    expect(index.get("muscular-system")).toMatchObject({ kind: "collection", children: ["muscular-system/muscles-of-lower-limb"] });
    expect(index.parent("muscular-system/muscles-of-lower-limb")?.id).toBe("muscular-system");
    expect(index.get("bonus-collection")).toBeUndefined();
  });

  it("drops groups with nothing in the GLB and strips Blender's duplicate apostrophes", () => {
    expect(index.get("muscular-system/muscles-of-lower-limb/empty-child")).toBeUndefined();
    expect(index.find("Heart")[0]?.name).toBe("Heart");
  });

  it("adds objects parented to the group's .g empty", () => {
    expect(index.members("heart")).toEqual(["Left atrium", "Left ventricle", "Papillary muscle"]);
  });

  it("derives bilateral groups from Left X / Right X siblings only when both exist", () => {
    const hand = index.find("hand")[0];
    expect(hand).toMatchObject({ kind: "bilateral", includes: ["regions-of-human-body/left-hand", "regions-of-human-body/right-hand"] });
    expect(index.members(hand?.id ?? "")).toEqual(["Scaphoid bone.l", "Scaphoid bone.r"]);
    expect(index.find("foot")).toEqual([]);
  });

  it("resolves curated groups from references and base names with both sides", () => {
    const quads = index.find("quads")[0];
    expect(quads?.kind).toBe("curated");
    expect(index.members(quads?.id ?? "")).toHaveLength(6);
    const legs = index.find("leg muscles")[0];
    expect(index.members(legs?.id ?? "")).toContain("Vastus medialis muscle.r");
    expect(legs?.members).toEqual(["Vastus medialis muscle.l", "Vastus medialis muscle.r"]);
  });

  it("fails loudly for curated references that match no group or no raw name", () => {
    expect(() => buildGroupIndex(hierarchy, glb, [{ name: "X", includes: ["Nowhere"] }])).toThrow(/matches 0 groups/);
    expect(() => buildGroupIndex(hierarchy, glb, [{ name: "X", baseNames: ["Nonexistent bone"] }])).toThrow(/no raw GLB name/);
    expect(() => buildGroupIndex(hierarchy, glb, [{ name: "X" }])).toThrow(/no members/);
  });

  it("reports unmatched hierarchy objects, split into helpers and anatomical objects", () => {
    expect(data.stats.unmatchedObjects).toEqual({
      total: 4,
      helperOrLabel: 2,
      anatomicalNotExported: 2,
      anatomicalSamples: ["Hand ligament.l", "Missing mesh"],
    });
    expect(data.stats.modelMeshes).toBe(glb.size);
    expect(data.stats.matchedObjects + data.stats.unmatchedObjects.total).toBe(data.stats.referencedObjects);
  });

  it("is deterministic and serialises to a document the loader accepts back", () => {
    const again = buildGroupIndex(hierarchy, glb, curated);
    expect(serializeGroupIndex(again)).toBe(serializeGroupIndex(data));
    const reloaded = parseGroupIndex(JSON.parse(serializeGroupIndex(data)));
    expect(reloaded.groups).toEqual(index.groups);
  });
});
