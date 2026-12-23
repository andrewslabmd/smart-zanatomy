import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { coversBothSides, expandToGroups, planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, loadCatalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { buildGroupData, parseHierarchyDump } from "./knowledge/buildGroups.js";
import { GROUP_DATA_PATH, GroupIndex, loadGroupIndex, sameWordStem } from "./knowledge/groupIndex.js";
import { resolveGroups } from "./knowledge/groupResolver.js";
import { GROUP_SYNONYMS } from "./knowledge/groupSynonyms.js";
import { LAY_SYNONYMS } from "./knowledge/laySynonyms.js";
import { analyseQuery } from "./queryAnalysis.js";
import path from "node:path";

const LARYNGEAL = [
  "Lateral crico-arytenoid muscle.l",
  "Lateral crico-arytenoid muscle.r",
  "Posterior crico-arytenoid muscle.l",
  "Posterior crico-arytenoid muscle.r",
  "Transverse arytenoid muscle",
];
const PHARYNGEAL = ["Inferior pharyngeal constrictor.l", "Inferior pharyngeal constrictor.r"];
const INTERCOSTAL = ["Internal intercostal muscle.l", "Internal intercostal muscle.r"];
const INTERNAL = ["Internal oblique muscle.l", "Internal oblique muscle.r"];
const NAMES = [...LARYNGEAL, ...PHARYNGEAL, ...INTERCOSTAL, ...INTERNAL, "Larynx", "Thyroid cartilage"];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const dump = parseHierarchyDump({
  roots: [
    { name: "Laryngeal muscles", objects: LARYNGEAL, children: [] },
    { name: "Pharyngeal muscles", objects: PHARYNGEAL, children: [] },
    { name: "Intercostal muscles", objects: INTERCOSTAL, children: [] },
    { name: "Muscles of abdomen", objects: INTERNAL, children: [] },
  ],
  objects: [],
});
const index = new GroupIndex(buildGroupData(dump, new Set(NAMES)), GROUP_SYNONYMS, [], LAY_SYNONYMS);
const aliases = loadAliasIndex();

function resolved(message: string) {
  return resolveGroups(analyseQuery(message), catalog, index, aliases);
}

describe("relative clause heads", () => {
  it("records the concepts before a relative pronoun", () => {
    const [phrase] = analyseQuery("show the laryngeal muscles that adjust the pitch").phrases;
    expect(phrase?.head).toEqual([["laryngeal"], expect.arrayContaining(["muscles"])]);
    expect(phrase?.concepts.length).toBeGreaterThan(phrase?.head?.length ?? 0);
  });

  it("works for the relative words of other languages", () => {
    const [phrase] = analyseQuery("muestra los musculos laringeos que tensan las cuerdas").phrases;
    expect(phrase?.head?.length).toBe(2);
  });

  it("sets no head for a phrase without a relative clause", () => {
    for (const message of ["show the laryngeal muscles", "show the femur and the patella"]) {
      for (const phrase of analyseQuery(message).phrases) expect(phrase.head).toBeUndefined();
    }
  });

  it("sets no head when the relative pronoun has no clause after it", () => {
    expect(analyseQuery("show the laryngeal muscles that").phrases[0]?.head).toBeUndefined();
  });

  it("does not turn the relative word into a concept", () => {
    const [phrase] = analyseQuery("show the pharyngeal muscles which raise the larynx").phrases;
    expect(phrase?.concepts.flat()).not.toContain("which");
  });
});

describe("sameWordStem", () => {
  it("joins plurals and noun / adjective pairs", () => {
    expect(sameWordStem("muscles", "muscle")).toBe(true);
    expect(sameWordStem("larynx", "laryngeal")).toBe(true);
    expect(sameWordStem("pharynx", "pharyngeal")).toBe(true);
    expect(sameWordStem("laryngeal", "laryngeals")).toBe(true);
    expect(sameWordStem("thorax", "thoracic")).toBe(true);
  });

  it("keeps different words with a common beginning apart", () => {
    expect(sameWordStem("intercostal", "internal")).toBe(false);
    expect(sameWordStem("anterior", "antebrachial")).toBe(false);
  });
});

describe("GroupIndex.findByWords", () => {
  it("reads the words of a group name in any order", () => {
    expect(index.findByWords("laryngeal muscles").map((group) => group.name)).toEqual(["Laryngeal muscles"]);
    expect(index.findByWords("muscles laryngeal").map((group) => group.name)).toEqual(["Laryngeal muscles"]);
  });

  it("lets a lay term stand for the structure it designates", () => {
    expect(index.findByWords("voice box muscles", aliases).map((group) => group.name)).toEqual(["Laryngeal muscles"]);
    expect(index.findByWords("throat muscles", aliases).map((group) => group.name)).toEqual(["Pharyngeal muscles"]);
  });

  it("never reads a single word or a partial overlap as a group", () => {
    expect(index.findByWords("muscles")).toEqual([]);
    expect(index.findByWords("laryngeal muscles of abdomen")).toEqual([]);
    expect(index.findByWords("intercostal internal muscles")).toEqual([]);
  });
});

describe("groups designated by the head of a relative clause", () => {
  it("resolves a phrase whose clause describes a function, both sides when none is said", () => {
    const both = resolved("show the voice box muscles that tense the cords");
    expect(both.groups.map((group) => [group.name, group.method])).toEqual([["Laryngeal muscles", "head"]]);
    expect(coversBothSides(both.names)).toBe(true);
    expect(new Set(both.names)).toEqual(new Set(LARYNGEAL));
  });

  it("keeps the laterality asked for", () => {
    const left = resolved("show the left voice box muscles that tense the cords").names;
    expect(left).toContain("Lateral crico-arytenoid muscle.l");
    expect(left).toContain("Transverse arytenoid muscle");
    expect(left.some((name) => name.endsWith(".r"))).toBe(false);
    const sided = resolved("show the muscles of the larynx that tense the cords on both sides").names;
    expect(coversBothSides(sided)).toBe(true);
  });

  it("does not read a head of a single concept as a group", () => {
    expect(resolved("show the muscles that tense the cords").groups).toEqual([]);
  });

  it("builds a command with every member of both sides when the model emits nothing", () => {
    const analysis = analyseQuery("show the voice box muscles that tense the cords on both sides");
    const plan = planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, index, aliases));
    const names = plan?.commands.flatMap((command) => ("names" in command ? command.names : [])) ?? [];
    expect(new Set(names)).toEqual(new Set(LARYNGEAL));
    expect(coversBothSides(names)).toBe(true);
    for (const name of names) expect(catalog.names.has(name)).toBe(true);
  });

  it("does not widen a model answer that narrowed a head-only group", () => {
    const analysis = analyseQuery("show the voice box muscles that tense the cords");
    const groups = resolveGroups(analysis, catalog, index, aliases);
    const narrowed = [{ type: "isolate" as const, names: ["Lateral crico-arytenoid muscle.l"] }];
    expect(expandToGroups(narrowed, groups)).toEqual(narrowed);
  });

  it("still completes a model answer for a group read without a relative clause", () => {
    const analysis = analyseQuery("show the voice box muscles");
    const groups = resolveGroups(analysis, catalog, index, aliases);
    const [command] = expandToGroups([{ type: "isolate", names: ["Lateral crico-arytenoid muscle.l"] }], groups);
    expect(command && "names" in command ? new Set(command.names) : null).toEqual(new Set(LARYNGEAL));
  });
});

const hasModel = existsSync(path.join(path.dirname(GROUP_DATA_PATH), "..", "exported", "z-anatomy-raw.glb"));

describe.skipIf(!hasModel)("with the real model", () => {
  it("resolves lay and function-describing phrases of a muscle group to every raw name of both sides", async () => {
    const real = await loadCatalog(path.join(path.dirname(GROUP_DATA_PATH), "..", "exported", "z-anatomy-raw.glb"));
    const realGroups = loadGroupIndex();
    const realAliases = loadAliasIndex();
    for (const message of [
      "show the voice box muscles that adjust the vocal folds on both sides",
      "show the muscles of the larynx",
      "isolate the voice box muscles",
    ]) {
      const analysis = analyseQuery(message);
      const resolution = resolveGroups(analysis, real, realGroups, realAliases);
      expect(resolution.groups.map((group) => group.name)).toEqual(["Laryngeal muscles"]);
      expect(coversBothSides(resolution.names)).toBe(true);
      for (const name of resolution.names) expect(real.names.has(name)).toBe(true);
    }
  });
});
