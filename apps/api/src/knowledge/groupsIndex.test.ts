import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { makeTempDir } from "../__fixtures__/buildGlb.js";
import { Catalog, loadCatalog } from "../glbCatalog.js";
import {
  emptyGroupIndex,
  GROUP_INDEX_VERSION,
  loadGroupIndex,
  normalizeGroupKey,
  parseGroupIndex,
  type AnatomyGroup,
  type GroupIndexData,
} from "./groupsIndex.js";

const dir = makeTempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const group = (partial: Partial<AnatomyGroup> & Pick<AnatomyGroup, "id" | "name" | "members">): AnatomyGroup => ({
  kind: "collection",
  sources: ["collection"],
  path: [partial.name],
  parent: null,
  children: [],
  aliases: [],
  ...partial,
});

const data = (groups: AnatomyGroup[]): GroupIndexData => ({
  version: GROUP_INDEX_VERSION,
  source: { blendFile: "f.blend", blenderVersion: "1", glbFile: "f.glb" },
  stats: {
    groups: groups.length,
    glbMeshNames: 0,
    glbNamesInAnyGroup: 0,
    glbNamesWithoutGroup: 0,
    unmatchedMembers: { memberships: 0, distinctObjects: 0, bySuffix: {} },
  },
  groups,
});

const SAMPLE = data([
  group({ id: "muscular", name: "4: Muscular system", members: ["Rectus.l", "Rectus.r", "Biceps.l"], children: ["hamstring-muscles"] }),
  group({
    id: "hamstring-muscles",
    name: "Hamstring muscles",
    kind: "curated",
    sources: ["curated"],
    parent: "muscular",
    path: ["4: Muscular system", "Hamstring muscles"],
    aliases: ["hamstrings"],
    members: ["Biceps.l"],
  }),
  group({ id: "kidney", name: "Kidney", members: ["Kidney.l", "Kidney.r"] }),
  group({ id: "left-kidney-stone", name: "Left kidney stone", members: ["Kidney.l"] }),
]);

describe("normalizeGroupKey", () => {
  it("lower-cases, drops ordinals and punctuation, folds plurals", () => {
    expect(normalizeGroupKey("5: Cardiovascular system")).toBe("cardiovascular system");
    expect(normalizeGroupKey("Hamstrings")).toBe("hamstring");
    expect(normalizeGroupKey("Lymphatic vessels")).toBe("lymphatic vessel");
    expect(normalizeGroupKey("Genital systems'")).toBe("genital system");
    expect(normalizeGroupKey("Pelvis")).toBe("pelvis");
    expect(normalizeGroupKey("Corpus")).toBe("corpus");
    expect(normalizeGroupKey("  !! ")).toBe("");
  });
});

describe("GroupIndex", () => {
  const index = parseGroupIndex(SAMPLE);

  it("looks groups up by id and navigates the hierarchy", () => {
    expect(index.size).toBe(4);
    expect(index.get("kidney")?.name).toBe("Kidney");
    expect(index.get("missing")).toBeUndefined();
    expect(index.children("muscular").map((g) => g.id)).toEqual(["hamstring-muscles"]);
    expect(index.lineage("hamstring-muscles").map((g) => g.id)).toEqual(["muscular", "hamstring-muscles"]);
    expect(index.lineage("missing")).toEqual([]);
  });

  it("finds groups by name, alias and plural form, best match first", () => {
    expect(index.find("hamstrings")[0]?.group.id).toBe("hamstring-muscles");
    expect(index.find("KIDNEYS")[0]).toMatchObject({ rank: 0, group: { id: "kidney" } });
    const ranked = index.find("kidney").map((match) => [match.group.id, match.rank]);
    expect(ranked).toEqual([
      ["kidney", 0],
      ["left-kidney-stone", 2],
    ]);
    expect(index.find("muscular system")[0]?.group.id).toBe("muscular");
    expect(index.find("")).toEqual([]);
    expect(index.find("zzz")).toEqual([]);
    expect(index.find("kidney", 1)).toHaveLength(1);
  });

  it("lists every group containing an exact raw name", () => {
    expect(index.groupsContaining("Biceps.l").map((g) => g.id)).toEqual(["muscular", "hamstring-muscles"]);
    expect(index.groupsContaining("biceps.l")).toEqual([]);
  });

  it("validates members against the exact names of the GLB catalog", () => {
    const names = ["Rectus.l", "Rectus.r", "Biceps.l", "Kidney.l"];
    const catalog = new Catalog(names.map((name, meshIndex) => ({ name, meshIndex, parentName: null })));
    const result = index.validate(catalog);
    expect(result.checked).toBe(7);
    expect(result.matched).toBe(6);
    expect(result.unmatched).toEqual([{ groupId: "kidney", member: "Kidney.r" }]);
  });
});

describe("parseGroupIndex", () => {
  it("rejects duplicate ids, dangling parents and dangling children", () => {
    const a = group({ id: "a", name: "A", members: ["x"] });
    expect(() => parseGroupIndex(data([a, { ...a }]))).toThrow(/Duplicate/);
    expect(() => parseGroupIndex(data([{ ...a, parent: "zz" }]))).toThrow(/unknown parent/);
    expect(() => parseGroupIndex(data([{ ...a, children: ["zz"] }]))).toThrow(/unknown child/);
  });

  it("rejects empty groups and wrong versions", () => {
    expect(() => parseGroupIndex(data([group({ id: "a", name: "A", members: [] })]))).toThrow();
    expect(() => parseGroupIndex({ ...data([]), version: 99 })).toThrow();
  });
});

describe("loadGroupIndex", () => {
  it("loads a file and yields an empty index when it is missing", async () => {
    const file = path.join(dir, "groups.json");
    writeFileSync(file, JSON.stringify(SAMPLE));
    expect((await loadGroupIndex(file)).size).toBe(4);
    expect(await loadGroupIndex(path.join(dir, "nope.json"))).toBe(emptyGroupIndex);
    expect(emptyGroupIndex.size).toBe(0);
  });

  it("does not hide malformed files", async () => {
    const file = path.join(dir, "bad.json");
    writeFileSync(file, "{not json");
    await expect(loadGroupIndex(file)).rejects.toThrow();
  });
});

describe("committed data/knowledge/groups.json", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  const groupsPath = path.join(repoRoot, "data", "knowledge", "groups.json");
  const glbPath = path.join(repoRoot, "data", "exported", "z-anatomy-raw.glb");

  it("is structurally valid and offers the required anatomical groups", async () => {
    const index = await loadGroupIndex(groupsPath);
    expect(index.size).toBeGreaterThan(100);
    const required = [
      "heart",
      "brain",
      "skull",
      "liver",
      "lungs",
      "kidneys",
      "rotator cuff",
      "quadriceps",
      "hamstrings",
      "rib cage",
      "spine",
      "hand",
      "foot",
      "upper limb",
      "lower limb",
      "pelvis",
      "cranial nerves",
    ];
    for (const query of required) {
      const best = index.find(query)[0];
      expect(best, query).toBeDefined();
      expect(best?.rank, query).toBe(0);
      expect(best?.group.members.length, query).toBeGreaterThan(0);
    }
  });

  it.runIf(existsSync(glbPath))("has every member present in the raw GLB catalog", async () => {
    const index = await loadGroupIndex(groupsPath);
    const catalog = await loadCatalog(glbPath);
    const result = index.validate(catalog);
    expect(result.unmatched).toEqual([]);
    expect(result.matched).toBe(result.checked);
    expect(index.data.stats.glbMeshNames).toBe(catalog.size);
  });
});
