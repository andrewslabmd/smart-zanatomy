import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { makeGroup, makeGroupIndex } from "./__fixtures__/groups.js";
import { buildGlb, makeTempDir, RAW_NODES, writeFixtureGlb } from "./__fixtures__/buildGlb.js";
import { Catalog, extractMeshNodes, GlbFormatError, loadCatalog, readGlbJsonChunk } from "./glbCatalog.js";

const dir = makeTempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("glbCatalog", () => {
  it("extracts every mesh node with exact untouched names and parents", async () => {
    const catalog = await loadCatalog(writeFixtureGlb(dir));
    expect(catalog.items).toEqual([
      { name: "Femur.l", meshIndex: 0, parentName: "Skeletal system.g" },
      { name: "Skull bone (raw).s", meshIndex: 1, parentName: "Skeletal system.g" },
      { name: "Frontal bone.s", meshIndex: 2, parentName: "Skull bone (raw).s" },
      { name: "Heart.t", meshIndex: 3, parentName: null },
    ]);
    expect(catalog.names.has("Skull bone (raw).s")).toBe(true);
    expect(catalog.names.has("skull bone (raw).s")).toBe(false);
  });

  it("skips nodes without a mesh and nodes without a name", () => {
    const names = extractMeshNodes({ nodes: RAW_NODES }).map((item) => item.name);
    expect(names).not.toContain("Skeletal system.g");
    expect(names).toHaveLength(4);
  });

  it("reads only the JSON chunk header", async () => {
    const file = path.join(dir, "truncated.glb");
    const full = buildGlb(RAW_NODES);
    // Cut away the whole BIN chunk: the JSON chunk alone must be enough.
    const jsonChunkEnd = 20 + full.readUInt32LE(12);
    writeFileSync(file, full.subarray(0, jsonChunkEnd));
    const catalog = await loadCatalog(file);
    expect(catalog.size).toBe(4);
  });

  it("returns an empty catalog when the model file is missing", async () => {
    const catalog = await loadCatalog(path.join(dir, "does-not-exist.glb"));
    expect(catalog.size).toBe(0);
    expect(catalog.search("femur", 10)).toEqual({ total: 0, items: [] });
  });

  it("rejects files that are not GLB", async () => {
    const file = path.join(dir, "not-a-glb.glb");
    writeFileSync(file, Buffer.alloc(64, 1));
    await expect(readGlbJsonChunk(file)).rejects.toBeInstanceOf(GlbFormatError);
  });

  it("searches case-insensitively over raw names, best matches first", () => {
    const catalog = new Catalog(extractMeshNodes({ nodes: RAW_NODES }));
    expect(catalog.search("BONE", 10).items.map((i) => i.name)).toEqual(["Frontal bone.s", "Skull bone (raw).s"]);
    expect(catalog.search("femur", 10).total).toBe(1);
    expect(catalog.search(undefined, 2)).toMatchObject({ total: 4 });
    expect(catalog.search("bone", 1)).toMatchObject({ total: 2, items: [{ name: "Frontal bone.s" }] });
  });

  it("expands a group to every exact member present in the catalog, uncapped", () => {
    const members = Array.from({ length: 300 }, (_, i) => `Part ${i}.s`);
    const groups = makeGroupIndex([makeGroup({ id: "big", name: "Big group", aliases: ["large set"], members: [...members, "Missing.s"] })]);
    const catalog = new Catalog(members.map((name, meshIndex) => ({ name, meshIndex, parentName: null })), groups);
    const [group] = catalog.findGroups("large set");
    expect(group?.id).toBe("big");
    expect(catalog.groupMembers(group!)).toEqual(members);
    expect(catalog.findGroups("nothing like it")).toEqual([]);
    expect(catalog.withGroups(groups).groups).toBe(groups);
    expect(new Catalog([]).findGroups("big group")).toEqual([]);
  });

  it("loads the group index next to the GLB, tolerating a missing groups file", async () => {
    const glb = writeFixtureGlb(dir);
    const groupsFile = path.join(dir, "groups.json");
    const index = makeGroupIndex([makeGroup({ id: "femur", name: "Femur", members: ["Femur.l"] })]);
    writeFileSync(groupsFile, JSON.stringify(index.data));
    const withGroups = await loadCatalog(glb, groupsFile);
    expect(withGroups.findGroups("femur")[0]?.id).toBe("femur");
    const without = await loadCatalog(glb, path.join(dir, "absent.json"));
    expect(without.groups.size).toBe(0);
    expect(without.size).toBe(4);
  });

  it("proposes candidate names per term", () => {
    const catalog = new Catalog(extractMeshNodes({ nodes: RAW_NODES }));
    expect(catalog.candidates(["femur", "heart"], 10).map((i) => i.name)).toEqual(["Femur.l", "Heart.t"]);
    expect(catalog.candidates([], 10)).toEqual([]);
  });
});
