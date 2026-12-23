import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { makeTempDir } from "../__fixtures__/buildGlb.js";
import { loadCatalog } from "../glbCatalog.js";
import { assertAllowedOutput, parseArgs } from "./generateGroups.js";
import { GroupIndex, GroupIndexError, emptyGroupIndex, groupKey, GROUPS_PATH, loadGroupIndex, parseGroupIndex, type GroupIndexData } from "./groupIndex.js";

const dir = makeTempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stats: GroupIndexData["stats"] = emptyGroupIndex.stats;

function doc(groups: unknown[]): unknown {
  return { version: 1, source: { blender: "t", model: "m" }, stats, groups };
}

const fixture = doc([
  { id: "heart", name: "Heart", kind: "collection", members: ["Left ventricle", "Right ventricle"], total: 2 },
  { id: "lung-l", name: "Left lung", kind: "collection", members: ["Lung.l"], total: 1 },
  { id: "lung-r", name: "Right lung", kind: "collection", members: ["Lung.r"], total: 1 },
  { id: "lungs", name: "Lungs", kind: "bilateral", includes: ["lung-l", "lung-r"], total: 2 },
  { id: "thorax", name: "Thorax", kind: "collection", children: ["heart", "lungs"], members: ["Sternum"], total: 5 },
  { id: "curated/heart", name: "Heart", kind: "curated", aliases: ["cardiac muscle"], includes: ["heart"], members: ["Aorta"], total: 3 },
]);

describe("GroupIndex", () => {
  const index = parseGroupIndex(fixture);

  it("unions own members, children and includes, sorted and unique", () => {
    expect(index.members("thorax")).toEqual(["Left ventricle", "Lung.l", "Lung.r", "Right ventricle", "Sternum"]);
    expect(index.members("lungs")).toEqual(["Lung.l", "Lung.r"]);
    expect(index.members("unknown")).toEqual([]);
  });

  it("navigates the collection tree", () => {
    expect(index.parent("heart")?.id).toBe("thorax");
    expect(index.parent("thorax")).toBeUndefined();
    expect(index.childrenOf("thorax").map((group) => group.id)).toEqual(["heart", "lungs"]);
  });

  it("finds groups by name or alias, ignoring case, accents, punctuation and plurals; curated first", () => {
    expect(index.find("HEART").map((group) => group.id)).toEqual(["curated/heart", "heart"]);
    expect(index.find("Cardiac  Muscle")[0]?.id).toBe("curated/heart");
    expect(index.find("lung")[0]?.id).toBe("lungs");
    expect(index.find("Lungs")[0]?.id).toBe("lungs");
    expect(index.find("   ")).toEqual([]);
    expect(index.find("kidney")).toEqual([]);
    expect(groupKey("Pulmón (L)")).toBe("pulmon l");
  });

  it("lists the groups of a raw name, most specific first", () => {
    expect(index.groupsOf("Lung.l")).toEqual(["lung-l", "lungs", "thorax"]);
    expect(index.groupsOf("Aorta")).toEqual(["curated/heart"]);
    expect(index.groupsOf("Nothing")).toEqual([]);
  });

  it("counts members that are not raw GLB names", () => {
    const raw = new Set(["Left ventricle", "Right ventricle", "Lung.l", "Lung.r", "Sternum"]);
    const result = index.validate(raw);
    expect(result.checked).toBe(6);
    expect(result.unmatched).toEqual([{ groupId: "curated/heart", name: "Aorta" }]);
  });

  it("rejects duplicate ids, unknown references and cycles", () => {
    const base = { name: "A", kind: "collection", total: 0 };
    expect(() => parseGroupIndex(doc([{ id: "a", ...base }, { id: "a", ...base }]))).toThrow(GroupIndexError);
    expect(() => parseGroupIndex(doc([{ id: "a", ...base, children: ["b"] }]))).toThrow(/unknown group "b"/);
    expect(() => parseGroupIndex(doc([{ id: "a", ...base, children: ["b"] }, { id: "b", ...base, includes: ["a"] }]))).toThrow(/cycle/);
  });

  it("rejects documents that do not match the schema", () => {
    expect(() => parseGroupIndex({ version: 2 })).toThrow();
    expect(() => parseGroupIndex(doc([{ id: "a", name: "A", kind: "weird", total: 0 }]))).toThrow();
  });

  it("loads from disk, and a missing file gives an empty index", async () => {
    const file = path.join(dir, "groups.json");
    writeFileSync(file, JSON.stringify(fixture));
    expect((await loadGroupIndex(file)).size).toBe(6);
    const missing = await loadGroupIndex(path.join(dir, "missing.json"));
    expect(missing.size).toBe(0);
    expect(missing).toBeInstanceOf(GroupIndex);
  });

  it("rejects a corrupt file instead of hiding it", async () => {
    const file = path.join(dir, "corrupt.json");
    writeFileSync(file, "{not json");
    await expect(loadGroupIndex(file)).rejects.toThrow();
  });
});

describe("generator guards", () => {
  it("parses flag/value pairs and rejects anything else", () => {
    expect([...parseArgs(["--hierarchy", "a.json", "--glb", "b.glb"])]).toEqual([
      ["hierarchy", "a.json"],
      ["glb", "b.glb"],
    ]);
    expect(() => parseArgs(["hierarchy", "a.json"])).toThrow(/Unexpected argument/);
    expect(() => parseArgs(["--hierarchy"])).toThrow(/Unexpected argument/);
  });

  it("only writes inside the knowledge directories", () => {
    expect(assertAllowedOutput(GROUPS_PATH)).toBe(GROUPS_PATH);
    const repo = path.resolve(path.dirname(GROUPS_PATH), "..", "..");
    expect(() => assertAllowedOutput(path.join(repo, "data", "raw", "groups.json"))).toThrow(/Refusing/);
    expect(() => assertAllowedOutput(path.join(repo, "data", "exported", "groups.json"))).toThrow(/Refusing/);
    expect(() => assertAllowedOutput(path.join(repo, "data", "knowledge", "..", "raw", "x.json"))).toThrow(/Refusing/);
  });
});

describe("committed group index (data/knowledge/groups.json)", () => {
  it("is present and well-formed", async () => {
    expect(existsSync(GROUPS_PATH)).toBe(true);
    const index = await loadGroupIndex();
    expect(index.size).toBeGreaterThan(100);
    expect(index.stats.groups).toBe(index.size);
  });

  it("offers the real anatomical groups, each with members", async () => {
    const index = await loadGroupIndex();
    const wanted = [
      "heart", "brain", "skull", "liver", "lungs", "kidneys", "rotator cuff muscles", "quadriceps", "hamstrings",
      "rib cage", "spine", "hand", "foot", "upper limb", "lower limb", "pelvis", "cranial nerves",
    ];
    for (const query of wanted) {
      const group = index.find(query)[0];
      expect(group, query).toBeDefined();
      expect(index.members(group?.id ?? "").length, query).toBeGreaterThan(0);
    }
    expect(index.members(index.find("hand")[0]?.id ?? "")).toContain("Scaphoid bone.l");
    expect(index.members(index.find("quadriceps")[0]?.id ?? "")).toContain("Rectus femoris muscle.r");
    expect(index.members(index.find("kidneys")[0]?.id ?? "")).toEqual(["Kidney.l", "Kidney.r", "Renal pelvis.l", "Renal pelvis.r"]);
  });

  it("keeps referential integrity and consistent totals", async () => {
    const index = await loadGroupIndex();
    for (const group of index.groups) expect(index.members(group.id), group.id).toHaveLength(group.total);
  });

  const glbPath = path.join(path.dirname(GROUPS_PATH), "..", "exported", "z-anatomy-raw.glb");
  it.skipIf(!existsSync(glbPath))("matches every member to a raw name of the real GLB (no unmatched members)", async () => {
    const index = await loadGroupIndex();
    const catalog = await loadCatalog(glbPath);
    const result = index.validate(catalog.names);
    expect(result.checked).toBeGreaterThan(0);
    expect(result.unmatched).toEqual([]);
    expect(index.stats.modelMeshes).toBe(catalog.size);
  });
});
