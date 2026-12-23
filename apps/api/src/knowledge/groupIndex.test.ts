import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadCatalog } from "../glbCatalog.js";
import { loadAliasIndex } from "./aliasIndex.js";
import { buildGroupData, parseHierarchyDump, serializeGroupData } from "./buildGroups.js";
import { EMPTY_GROUP_DATA, GROUP_DATA_PATH, GroupIndex, loadGroupIndex, readGroupData } from "./groupIndex.js";
import { GROUP_PARTS, GROUP_SYNONYMS } from "./groupSynonyms.js";
import { LAY_SYNONYMS } from "./laySynonyms.js";

const GLB_PATH = path.join(path.dirname(GROUP_DATA_PATH), "..", "exported", "z-anatomy-raw.glb");
const dir = mkdtempSync(path.join(os.tmpdir(), "groups-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const dump = parseHierarchyDump({
  roots: [
    {
      name: "Skeletal system",
      objects: [],
      children: [
        { name: "Cranium", objects: ["Frontal bone", "Parietal bone.l", "Parietal bone.r"], children: [] },
        { name: "Thoracic skeleton", objects: ["Sternum"], children: [{ name: "Ribs", objects: ["First rib.l"], children: [] }] },
      ],
    },
    { name: "Rotator cuff muscles", objects: ["Supraspinatus muscle.l"], children: [] },
  ],
  objects: [],
});
const names = new Set(["Frontal bone", "Parietal bone.l", "Parietal bone.r", "Sternum", "First rib.l", "Supraspinatus muscle.l"]);
const small = new GroupIndex(buildGroupData(dump, names), GROUP_SYNONYMS);

describe("GroupIndex lookups", () => {
  it("finds groups by exact name, plural and singular readings", () => {
    expect(small.byName("Cranium")?.members).toHaveLength(3);
    expect(small.find("cranium").map((group) => group.id)).toEqual(["cranium"]);
    expect(small.find("Ribs").map((group) => group.id)).toEqual(["ribs"]);
    expect(small.find("rib").map((group) => group.id)).toEqual(["ribs"]);
    expect(small.find("craniums").map((group) => group.id)).toEqual(["cranium"]);
  });

  it("resolves lay synonyms and word prefixes to groups", () => {
    expect(small.find("skull").map((group) => group.id)).toEqual(["cranium"]);
    expect(small.find("rib cage").map((group) => group.id)).toEqual(["thoracic-skeleton"]);
    expect(small.find("rotator cuff").map((group) => group.id)).toEqual(["rotator-cuff-muscles"]);
    expect(small.find("thoracic").map((group) => group.id)).toEqual(["thoracic-skeleton"]);
    expect(small.find("zzz unknown")).toEqual([]);
    expect(small.find("   ")).toEqual([]);
  });

  it("reads a lay synonym whose target is a group the alias data does not know", () => {
    const lay = new GroupIndex(buildGroupData(dump, names), GROUP_SYNONYMS, [], [{ terms: ["head bone", "headbone"], targets: ["Cranium"] }]);
    expect(lay.find("head bone", undefined, false).map((group) => group.id)).toEqual(["cranium"]);
    expect(lay.find("headbones", undefined, false).map((group) => group.id)).toEqual(["cranium"]);
    expect(small.find("head bone", undefined, false)).toEqual([]);
  });

  it("walks the hierarchy", () => {
    expect(small.roots().map((group) => group.id)).toEqual(["rotator-cuff-muscles", "skeletal-system"]);
    expect(small.childrenOf("thoracic-skeleton").map((group) => group.id)).toEqual(["ribs"]);
    expect(small.parentsOf("ribs").map((group) => group.id)).toEqual(["thoracic-skeleton"]);
    expect(small.childrenOf("nothing")).toEqual([]);
  });

  it("lists the groups containing a raw node, most specific first", () => {
    expect(small.groupsContaining("First rib.l").map((group) => group.id)).toEqual(["ribs", "thoracic-skeleton", "skeletal-system"]);
    expect(small.groupsContaining("Nope")).toEqual([]);
  });

  it("reports members missing from a model", () => {
    const missing = small.unmatchedMembers(new Set(["Frontal bone"]));
    expect(missing.get("cranium")).toEqual(["Parietal bone.l", "Parietal bone.r"]);
    expect(small.unmatchedMembers(names).size).toBe(0);
  });
});

describe("readGroupData", () => {
  it("returns empty data for a missing file and rejects malformed data", () => {
    expect(readGroupData(path.join(dir, "missing.json"))).toBe(EMPTY_GROUP_DATA);
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ version: 1 }));
    expect(() => readGroupData(bad)).toThrow();
  });

  it("reads what the generator serialised", () => {
    const file = path.join(dir, "groups.json");
    const data = buildGroupData(dump, names);
    writeFileSync(file, serializeGroupData(data));
    expect(readGroupData(file)).toEqual(data);
  });
});

describe("generated data/knowledge/groups.json", () => {
  const index = loadGroupIndex();

  it("contains the anatomical groups of the hierarchy", () => {
    expect(index.size).toBeGreaterThan(500);
    for (const name of [
      "Heart",
      "Brain",
      "Cranium",
      "Liver",
      "Lungs",
      "Kidney",
      "Rotator cuff muscles",
      "Anterior compartment of thigh",
      "Posterior compartment of thigh",
      "Thoracic skeleton",
      "Ribs",
      "Vertebral column",
      "Hand",
      "Foot",
      "Upper limb",
      "Lower limb",
      "Pelvis",
      "Bony pelvis",
      "Cranial nerves",
    ]) {
      expect(index.byName(name), name).toBeDefined();
    }
  });

  it("answers lay and plural phrases without hardcoded members", () => {
    const aliasIndex = loadAliasIndex();
    for (const phrase of ["hamstrings", "rotator cuff", "rib cage", "spine", "skull", "kidneys", "cranial nerves", "quadriceps"]) {
      expect(index.find(phrase, aliasIndex).length, phrase).toBeGreaterThan(0);
    }
  });

  it("keeps laterality suffixes of raw names and bilateral groups cover both sides", () => {
    const hand = index.byName("Hand");
    expect(hand?.members.some((name) => name.endsWith(".l"))).toBe(true);
    expect(hand?.members.some((name) => name.endsWith(".r"))).toBe(true);
    expect(index.byName("Kidney")?.members).toEqual(["Kidney.l", "Kidney.r"]);
  });

  it("every synonym targets a group that exists", () => {
    for (const synonym of GROUP_SYNONYMS) {
      for (const target of synonym.targets) expect(index.byName(target), target).toBeDefined();
    }
  });

  it("every part of a whole is a group that exists", () => {
    for (const { group, parts } of GROUP_PARTS) {
      expect(index.byName(group), group).toBeDefined();
      for (const part of parts) expect(index.byName(part), part).toBeDefined();
    }
  });

  it("reads every lay synonym that targets a group, even when the data has no alias term for it", () => {
    const aliasIndex = loadAliasIndex();
    let checked = 0;
    for (const synonym of LAY_SYNONYMS) {
      for (const target of synonym.targets) {
        const group = index.byName(target);
        if (group === undefined) continue;
        for (const term of synonym.terms) {
          expect(index.find(term, aliasIndex, false).map((found) => found.id), term).toContain(group.id);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(index.find("voice box", aliasIndex, false).map((group) => group.name)).toEqual(["Larynx"]);
  });

  it("a whole larynx is its cartilages, muscles and joints, not the epiglottis alone", () => {
    const larynx = index.byName("Larynx");
    const whole = larynx === undefined ? [] : index.wholeMembers(larynx);
    expect(larynx?.members).toEqual(["Epiglottis"]);
    for (const part of ["Laryngeal cartilages", "Laryngeal muscles", "Laryngeal joints"]) {
      const members = index.byName(part)?.members ?? [];
      expect(members.length, part).toBeGreaterThan(0);
      for (const member of members) expect(whole, member).toContain(member);
    }
  });

  it("hierarchy links are symmetric", () => {
    for (const group of index.groups) {
      for (const child of index.childrenOf(group.id)) expect(child.parents).toContain(group.id);
      for (const parent of index.parentsOf(group.id)) expect(parent.children).toContain(group.id);
    }
  });

  const hasGlb = existsSync(GLB_PATH);
  it.skipIf(!hasGlb)("every member is an exact node name of data/exported/z-anatomy-raw.glb", async () => {
    const catalog = await loadCatalog(GLB_PATH);
    expect(catalog.size).toBeGreaterThan(0);
    expect(index.unmatchedMembers(catalog.names).size).toBe(0);
    expect(index.data.stats.glbMeshes).toBe(catalog.size);
    expect(index.data.stats.glbMeshesInNoGroup).toBe(0);
  });
});
