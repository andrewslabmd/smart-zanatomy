import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, loadCatalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { buildGroupData, parseHierarchyDump } from "./knowledge/buildGroups.js";
import { GROUP_DATA_PATH, GroupIndex, loadGroupIndex } from "./knowledge/groupIndex.js";
import { resolveGroups } from "./knowledge/groupResolver.js";
import { GROUP_SYNONYMS } from "./knowledge/groupSynonyms.js";
import { analyseQuery, positionEponyms } from "./queryAnalysis.js";

const pair = (name: string) => [`${name}.l`, `${name}.r`];
const KNEE = [
  ...pair("Anterior cruciate ligament"),
  ...pair("Posterior cruciate ligament"),
  ...pair("Fibular collateral ligament"),
  ...pair("Medial meniscus"),
  ...pair("Lateral meniscus"),
  ...pair("Anterior meniscotibial ligament (Medial meniscus)"),
];
const TIBIAL = [...pair("Deep part of tibial collateral ligament"), ...pair("Superficial part of tibial collateral ligament")];
const ELBOW = [...pair("Radial collateral ligament"), ...pair("Ulnar collateral ligament"), ...pair("Annular ligament of radius")];
const ANKLE_MEDIAL = [...pair("Posterior tibiotalar ligament"), ...pair("Tibiocalcaneal ligament"), ...pair("Tibionavicular ligament")];
const ANKLE_LATERAL = [...pair("Anterior talofibular ligament"), ...pair("Calcaneofibular ligament")];
const NAMES = [...KNEE, ...TIBIAL, ...ELBOW, ...ANKLE_MEDIAL, ...ANKLE_LATERAL, "Patella.l", "Patella.r"];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const groups = new GroupIndex(
  buildGroupData(
    parseHierarchyDump({
      roots: [
        {
          name: "Knee joint",
          objects: KNEE,
          children: [{ name: "Tibial collateral ligament", objects: TIBIAL, children: [] }],
        },
        { name: "Elbow joint", objects: ELBOW, children: [] },
        { name: "Medial collateral ligament of ankle", objects: ANKLE_MEDIAL, children: [] },
        { name: "Lateral collateral ligament of ankle", objects: ANKLE_LATERAL, children: [] },
      ],
      objects: [],
    }),
    new Set(NAMES),
  ),
  GROUP_SYNONYMS,
);
const aliases = loadAliasIndex();

function namesFor(message: string, side: "l" | "r" | null = null): string[] {
  const analysis = analyseQuery(message);
  const plan = planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
  const names = [...new Set(plan?.commands.flatMap((command) => ("names" in command ? command.names : [])))].sort();
  for (const name of names) {
    expect(catalog.names.has(name)).toBe(true);
    if (side !== null) expect(name.endsWith(`.${side}`)).toBe(true);
  }
  return names;
}

describe("a structure named inside a region", () => {
  it.each([
    ["Isolate the medial collateral ligament of the left knee", "l", TIBIAL.filter((name) => name.endsWith(".l"))],
    ["isolate the medial collateral ligament of the right knee", "r", TIBIAL.filter((name) => name.endsWith(".r"))],
    ["isolate the left knee lateral collateral ligament", "l", ["Fibular collateral ligament.l"]],
    ["isolate the lateral collateral ligament of the right elbow", "r", ["Radial collateral ligament.r"]],
    ["isolate the medial collateral ligament of the left elbow", "l", ["Ulnar collateral ligament.l"]],
  ] as const)("reads the position qualifier as the bone the raw names use: %s", (message, side, expected) => {
    expect(namesFor(message, side)).toEqual([...expected].sort());
  });

  it("never reaches into another region that merely shares the words", () => {
    const names = namesFor("isolate the medial collateral ligament of the left knee");
    for (const ankle of [...ANKLE_MEDIAL, ...ANKLE_LATERAL]) expect(names).not.toContain(ankle);
    for (const elbow of ELBOW) expect(names).not.toContain(elbow);
  });

  it("answers both sides when none is asked", () => {
    expect(namesFor("isolate the lateral collateral ligament of the knee")).toEqual(pair("Fibular collateral ligament"));
  });

  it("selects every structure of the region that fits a plural category", () => {
    expect(namesFor("show the cruciate ligaments of the knee")).toEqual(
      [...pair("Anterior cruciate ligament"), ...pair("Posterior cruciate ligament")].sort(),
    );
  });

  it("keeps the whole group for a phrase that is exactly the group", () => {
    expect(namesFor("isolate the medial collateral ligament")).toEqual([...ANKLE_MEDIAL].sort());
    expect(namesFor("isolate the medial collateral ligament of ankle")).toEqual([...ANKLE_MEDIAL].sort());
  });

  it("marks the partial reading as a group of its own", () => {
    const analysis = analyseQuery("isolate the medial collateral ligament of the left knee");
    const resolution = resolveGroups(analysis, catalog, groups, aliases);
    expect(resolution.groups.map((group) => [group.method, group.side])).toEqual([["scoped", "l"]]);
    expect(resolution.groups[0]?.id).not.toBe("knee-joint");
  });

  it("selects nothing when the region holds no such structure", () => {
    const analysis = analyseQuery("isolate the patellar tendon of the left elbow");
    const resolution = resolveGroups(analysis, catalog, groups, aliases);
    expect(resolution.groups.every((group) => group.method !== "scoped")).toBe(true);
  });
});

describe("position eponyms", () => {
  it("lists the bones that stand for a position word", () => {
    expect(positionEponyms(["medial", "middle"])).toEqual(["tibial", "ulnar"]);
    expect(positionEponyms(["lateral"])).toEqual(["fibular", "radial"]);
    expect(positionEponyms(["anterior"])).toEqual([]);
  });

  it("only applies when no raw name satisfies the phrase as typed", () => {
    const names = (text: string) => catalog.resolvePhrase(analyseQuery(text).phrases[0]!, 60).map((item) => item.name);
    expect(names("medial meniscus")).toEqual(pair("Medial meniscus"));
    expect(names("lateral collateral ligament")).toEqual(
      expect.arrayContaining(["Fibular collateral ligament.l", "Radial collateral ligament.l"]),
    );
  });
});

describe("Catalog.resolveWithin", () => {
  it("reads the phrase inside the scope only", () => {
    const phrase = analyseQuery("isolate the collateral ligament").phrases[0]!;
    expect(catalog.resolveWithin(ELBOW, phrase, 60).map((item) => item.name).sort()).toEqual(
      [...pair("Radial collateral ligament"), ...pair("Ulnar collateral ligament")].sort(),
    );
    expect(catalog.resolveWithin(["not a node"], phrase, 60)).toEqual([]);
  });
});

describe("the real model", () => {
  const glb = path.join(path.dirname(GROUP_DATA_PATH), "..", "exported", "z-anatomy-raw.glb");

  it.skipIf(!existsSync(glb))("resolves a structure of a joint to exact raw names of that joint", async () => {
    const real = await loadCatalog(glb);
    const realGroups = loadGroupIndex();
    const names = (message: string) => {
      const analysis = analyseQuery(message);
      const plan = planDeterministicCommand(analysis, real, resolveGroups(analysis, real, realGroups, aliases));
      return [...new Set(plan?.commands.flatMap((command) => ("names" in command ? command.names : [])))].sort();
    };
    const knee = names("Isolate the medial collateral ligament of the left knee");
    expect(knee).toEqual(["Deep part of tibial collateral ligament.l", "Superficial part of tibial collateral ligament.l"]);
    expect(names("isolate the lateral collateral ligament of the right knee")).toEqual(["Fibular collateral ligament.r"]);
    for (const name of [...knee, ...names("isolate the medial collateral ligament of the right elbow")]) {
      expect(real.names.has(name)).toBe(true);
    }
  });
});
