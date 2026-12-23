import { describe, expect, it } from "vitest";
import { gatherCandidates } from "../assistant.js";
import { expandToGroups, groundedNames, planDeterministicCommand, restrictToGrounded } from "../deterministicCommand.js";
import { Catalog, type CatalogItem } from "../glbCatalog.js";
import { analyseQuery } from "../queryAnalysis.js";
import { loadAliasIndex } from "./aliasIndex.js";
import { buildGroupData, parseHierarchyDump } from "./buildGroups.js";
import { GroupIndex } from "./groupIndex.js";
import { resolveGroups } from "./groupResolver.js";
import { GROUP_SYNONYMS } from "./groupSynonyms.js";

/**
 * Z-Anatomy files the branches of a nerve and the muscles it supplies under a group of the nerve's own name.
 * A foreign name of the nerve designates the nerve, never that whole family.
 */
const SCIATIC = ["Sciatic nerve.l", "Sciatic nerve.r"];
const TIBIAL = ["Tibial nerve.l", "Tibial nerve.r"];
const MUSCLE = ["(Opponens digiti minimi muscle of foot).l", "(Opponens digiti minimi muscle of foot).r"];
const FAMILY = [...MUSCLE, ...SCIATIC, ...TIBIAL];
const NAMES = [...FAMILY, "Heart.t", "Femur.l", "Femur.r"];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const dump = parseHierarchyDump({
  roots: [
    { name: "Sciatic nerve", objects: FAMILY, children: [] },
    { name: "Tibial nerve", objects: [...MUSCLE, ...TIBIAL], children: [] },
  ],
  objects: [],
});
const groups = new GroupIndex(buildGroupData(dump, new Set(NAMES)), GROUP_SYNONYMS);
const aliases = loadAliasIndex();
const knowledge = { aliases, groups };

function resolved(message: string) {
  return resolveGroups(analyseQuery(message), catalog, groups, aliases);
}

function plan(message: string) {
  const analysis = analyseQuery(message);
  return planDeterministicCommand(analysis, catalog, resolved(message));
}

// Foreign names (Latin, Spanish, French, Italian, Portuguese) of the structure that has a group of the same name.
const FOREIGN = [
  "nervus ischiadicus",
  "nervio ciatico",
  "nerf sciatique",
  "nervo sciatico",
  "nervo ciatico",
];

describe("a foreign name of a structure that owns a group of its own name", () => {
  it.each(FOREIGN)("never reaches beyond the structure: %s", (term) => {
    // Either the group layer reads it as the structure, or it leaves it to the catalog layer.
    for (const name of resolved(`show the ${term}`).names) expect(SCIATIC).toContain(name);
  });

  it("reads a Latin name through the group layer as the structure", () => {
    expect(resolved("show the nervus ischiadicus").names.sort()).toEqual(SCIATIC);
  });

  it.each(FOREIGN)("plans the structure, not the family it heads: %s", (term) => {
    const planned = plan(`show the ${term}`);
    const names = planned?.commands.flatMap((command) => ("names" in command ? command.names : []));
    expect(new Set(names)).toEqual(new Set(SCIATIC));
  });

  it("applies the laterality of the phrase", () => {
    expect(resolved("show the nervus ischiadicus on the left").names).toEqual(["Sciatic nerve.l"]);
    expect(resolved("show the nervus ischiadicus on the right").names).toEqual(["Sciatic nerve.r"]);
  });

  it("keeps a coordinated list of structures exact", () => {
    for (const message of [
      "show the nervus ischiadicus and the tibial nerve on both sides",
      "Zeige den Nervus ischiadicus und den Nervus tibialis auf beiden Seiten",
    ]) {
      const planned = plan(message);
      const names = planned?.commands.flatMap((command) => ("names" in command ? command.names : [])) ?? [];
      expect(new Set(names)).toEqual(new Set([...SCIATIC, ...TIBIAL]));
      expect(names.every((name) => catalog.names.has(name))).toBe(true);
    }
  });

  it("grounds the request on the structure, so a model's extra neighbours are dropped", () => {
    const message = "Zeige den Nervus ischiadicus und den Nervus tibialis auf beiden Seiten";
    const analysis = analyseQuery(message);
    const found = resolved(message);
    const grounded = groundedNames(analysis, catalog, found);
    expect(grounded).toEqual(new Set([...SCIATIC, ...TIBIAL]));
    const model = [{ type: "focus" as const, names: [...SCIATIC, ...TIBIAL, ...MUSCLE] }];
    expect(restrictToGrounded(model, grounded ?? new Set())).toEqual([{ type: "focus", names: [...SCIATIC, ...TIBIAL] }]);
    // A model answer on a single side is completed to the structure, never to the family.
    const completed = expandToGroups([{ type: "focus", names: ["Sciatic nerve.l"] }], found);
    expect(completed).toEqual([{ type: "focus", names: ["Sciatic nerve.l", "Sciatic nerve.r"] }]);
  });

  it("offers only raw catalog names as candidates", () => {
    const names = gatherCandidates("show the nervus ischiadicus", catalog, knowledge).map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(SCIATIC));
    expect(names).not.toEqual(expect.arrayContaining(MUSCLE));
    for (const name of names) expect(catalog.names.has(name)).toBe(true);
  });

  it("still expands a group that is no structure of the model", () => {
    const withGroup = new GroupIndex(
      buildGroupData(
        parseHierarchyDump({ roots: [{ name: "Thigh bones", objects: ["Femur.l", "Femur.r"], children: [] }], objects: [] }),
        new Set(NAMES),
      ),
      GROUP_SYNONYMS,
    );
    const result = resolveGroups(analyseQuery("show the thigh bones"), catalog, withGroup, aliases);
    expect(result.names.sort()).toEqual(["Femur.l", "Femur.r"]);
  });
});
