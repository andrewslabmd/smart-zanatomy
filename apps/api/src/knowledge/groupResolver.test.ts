import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { namedCommands, MAX_NAMES_PER_COMMAND } from "../commands.js";
import { expandToGroups, groundedNames, planDeterministicCommand, solidifyFocus } from "../deterministicCommand.js";
import { Catalog, loadCatalog, type CatalogItem } from "../glbCatalog.js";
import { analyseQuery } from "../queryAnalysis.js";
import { loadAliasIndex } from "./aliasIndex.js";
import { buildGroupData, parseHierarchyDump } from "./buildGroups.js";
import { GROUP_DATA_PATH, GroupIndex, loadGroupIndex } from "./groupIndex.js";
import { resolveGroups } from "./groupResolver.js";
import { GROUP_SYNONYMS } from "./groupSynonyms.js";
import { LAY_SYNONYMS } from "./laySynonyms.js";

const MANY = Array.from({ length: 150 }, (_, index) => `Hand bone ${String(index).padStart(3, "0")}.l`);
const NAMES = [
  "Right ventricle",
  "Left ventricle",
  "Right atrium",
  "Left atrium",
  "Infraspinatus muscle.l",
  "Infraspinatus muscle.r",
  "Supraspinatus muscle.l",
  "Supraspinatus muscle.r",
  "Superior lobe of left lung",
  "Superior lobe of right lung",
  "Inferior lobe of left lung",
  "Inferior lobe of right lung",
  "Patella.l",
  "Patella.r",
  "Clavicle.l",
  "Clavicle.r",
  "Femur.l",
  "Femur.r",
  "Frontal bone",
  "Parietal bone.l",
  "Parietal bone.r",
  ...MANY,
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const dump = parseHierarchyDump({
  roots: [
    { name: "Heart", objects: NAMES.slice(0, 4), children: [] },
    { name: "Rotator cuff muscles", objects: NAMES.slice(4, 8), children: [] },
    { name: "Lungs", objects: NAMES.slice(8, 12), children: [] },
    { name: "Left lung", objects: ["Superior lobe of left lung", "Inferior lobe of left lung"], children: [] },
    { name: "Right lung", objects: ["Superior lobe of right lung", "Inferior lobe of right lung"], children: [] },
    { name: "Patella", objects: ["Patella.l", "Patella.r"], children: [] },
    { name: "Cranium", objects: NAMES.slice(18, 21), children: [] },
    { name: "Hand", objects: MANY, children: [] },
  ],
  objects: [],
});
const groups = new GroupIndex(buildGroupData(dump, new Set(NAMES)), GROUP_SYNONYMS);
const aliases = loadAliasIndex();

function resolved(message: string) {
  return resolveGroups(analyseQuery(message), catalog, groups, aliases);
}

describe("resolveGroups", () => {
  it("expands a group to every exact raw name of its members", () => {
    const result = resolved("show the heart");
    expect(result.groups.map((group) => group.name)).toEqual(["Heart"]);
    expect(result.names).toEqual([...NAMES.slice(0, 4)].sort());
  });

  it("reads lay words and other languages through the layers", () => {
    expect(resolved("isolate the rotator cuff").names).toHaveLength(4);
    expect(resolved("muestra el cráneo").groups.map((group) => group.name)).toEqual(["Cranium"]);
    expect(resolved("show the skull").groups.map((group) => group.name)).toEqual(["Cranium"]);
  });

  it("applies the laterality of the phrase to the members", () => {
    const left = resolved("show the left lung");
    expect(left.names.sort()).toEqual(["Inferior lobe of left lung", "Superior lobe of left lung"]);
    expect(left.groups.every((group) => group.side === "l")).toBe(true);
    expect(resolved("show the lungs").names).toHaveLength(4);
  });

  it("is never truncated: a group of 150 names comes whole", () => {
    const result = resolved("show the hand");
    expect(result.names).toHaveLength(MANY.length);
    expect(new Set(result.names)).toEqual(new Set(MANY));
  });

  it("leaves a phrase that is exactly a raw structure to the catalog layer", () => {
    expect(resolved("show both clavicles").phrases).toEqual([null]);
    expect(resolved("show the femur").phrases).toEqual([null]);
  });

  it("reads a misspelled group name", () => {
    const result = resolved("show the cranim");
    expect(result.groups.map((group) => group.name)).toEqual(["Cranium"]);
  });

  it("finds nothing for unknown words and returns only names of the model", () => {
    expect(resolved("show the xyzzyq").names).toEqual([]);
    for (const name of resolved("show the hand and the heart").names) expect(catalog.names.has(name)).toBe(true);
  });

  it("is deterministic", () => {
    expect(resolved("show the heart and the left lung")).toEqual(resolved("show the heart and the left lung"));
  });
});

describe("group-aware plans", () => {
  it("builds the commands from every member of the group", () => {
    const message = "isolate the hand";
    const analysis = analyseQuery(message);
    const plan = planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
    expect(plan?.commands).toEqual([{ type: "isolate", names: [...MANY].sort() }]);
  });

  it("showing a whole group isolates it, so no translucent layer washes it out", () => {
    const message = "show the heart";
    const analysis = analyseQuery(message);
    const plan = planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
    expect(plan?.commands).toEqual([{ type: "isolate", names: [...NAMES.slice(0, 4)].sort() }]);
  });

  it("an explicit fade request still fades the surroundings of the group", () => {
    const analysis = analyseQuery("fade everything except the heart");
    const plan = planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
    expect(plan?.commands.map((command) => command.type)).toEqual(["fade_others"]);
  });

  it("turns the model's fade_others + focus on a shown group into one isolate", () => {
    const heart = [...NAMES.slice(0, 4)].sort();
    const model = [
      { type: "fade_others", names: heart },
      { type: "focus", names: heart },
      { type: "set_view", preset: "anterior" },
    ] as const;
    const shown = analyseQuery("show the heart");
    const solid = solidifyFocus(model, shown, resolveGroups(shown, catalog, groups, aliases));
    expect(solid).toEqual([{ type: "isolate", names: heart }, { type: "set_view", preset: "anterior" }]);
    const faded = analyseQuery("fade everything except the heart");
    expect(solidifyFocus(model, faded, resolveGroups(faded, catalog, groups, aliases))).toEqual(model);
    const unrelated = analyseQuery("show the femur");
    expect(solidifyFocus(model, unrelated, resolveGroups(unrelated, catalog, groups, aliases))).toEqual(model);
  });

  it("grounds a request on the group names", () => {
    const analysis = analyseQuery("show the rotator cuff");
    const grounded = groundedNames(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
    expect(grounded && [...grounded].sort()).toEqual(NAMES.slice(4, 8).sort());
  });

  it("completes a model command to the whole group and leaves other commands alone", () => {
    const analysis = analyseQuery("isolate the rotator cuff");
    const resolution = resolveGroups(analysis, catalog, groups, aliases);
    const expanded = expandToGroups(
      [
        { type: "isolate", names: ["Infraspinatus muscle.l"] },
        { type: "hide", names: ["Femur.l"] },
        { type: "reset_camera" },
      ],
      resolution,
    );
    expect(expanded[0]).toEqual({ type: "isolate", names: expect.arrayContaining(NAMES.slice(4, 8)) });
    expect(expanded[0] && "names" in expanded[0] && expanded[0].names).toHaveLength(4);
    expect(expanded.slice(1)).toEqual([{ type: "hide", names: ["Femur.l"] }, { type: "reset_camera" }]);
  });
});

describe("namedCommands", () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => `Name ${index}`);

  it("keeps a list under the limit in one command", () => {
    expect(namedCommands("isolate", many(500))).toEqual([{ type: "isolate", names: many(500) }]);
    expect(namedCommands("show", [])).toEqual([]);
  });

  it("splits show and hide over several valid commands", () => {
    const commands = namedCommands("hide", many(MAX_NAMES_PER_COMMAND * 2 + 1));
    expect(commands).toHaveLength(3);
    expect(commands.flatMap((command) => ("names" in command ? command.names : []))).toEqual(many(MAX_NAMES_PER_COMMAND * 2 + 1));
  });

  it("caps the commands that replace the selection", () => {
    const commands = namedCommands("isolate", many(MAX_NAMES_PER_COMMAND + 5));
    expect(commands).toHaveLength(1);
    expect("names" in commands[0]! && commands[0].names).toHaveLength(MAX_NAMES_PER_COMMAND);
  });
});

describe("GroupIndex.wholeMembers", () => {
  const nested = new GroupIndex(
    buildGroupData(
      parseHierarchyDump({
        roots: [
          { name: "Whole", objects: ["Femur.l"], children: [{ name: "Inner", objects: ["Femur.r"], children: [] }] },
          { name: "Vessels", objects: ["Patella.l"], children: [] },
        ],
        objects: [],
      }),
      new Set(NAMES),
    ),
    [],
    [{ group: "Whole", parts: ["Vessels"] }],
  );

  it("adds the sub-groups and the declared parts of a group", () => {
    expect(nested.wholeMembers(nested.byName("Whole")!)).toEqual(["Femur.l", "Femur.r", "Patella.l"]);
    expect(nested.wholeMembers(nested.byName("Inner")!)).toEqual(["Femur.r"]);
    expect(nested.wholeMembers(nested.byName("Vessels")!)).toEqual(["Patella.l"]);
  });
});

describe("Catalog.itemsByNames", () => {
  it("returns the items of exact names once each and skips unknown names", () => {
    expect(catalog.itemsByNames(["Patella.l", "nope", "Patella.l", "Femur.r"]).map((item) => item.name)).toEqual(["Patella.l", "Femur.r"]);
  });
});

describe("GroupIndex.fuzzyFind", () => {
  it("reads a typo of a group name and rejects short or unrelated text", () => {
    expect(groups.fuzzyFind("cranim", aliases).map((group) => group.name)).toEqual(["Cranium"]);
    expect(groups.fuzzyFind("abc", aliases)).toEqual([]);
    expect(groups.fuzzyFind("qqqqqqqq", aliases)).toEqual([]);
  });
});

describe("the real model", () => {
  const glb = path.join(path.dirname(GROUP_DATA_PATH), "..", "exported", "z-anatomy-raw.glb");

  it.skipIf(!existsSync(glb))("resolves the reference requests to exact raw names without any special case", async () => {
    const real = await loadCatalog(glb);
    const realGroups = loadGroupIndex();
    const names = (message: string) => {
      const analysis = analyseQuery(message);
      const plan = planDeterministicCommand(analysis, real, resolveGroups(analysis, real, realGroups, aliases));
      return [...new Set(plan?.commands.flatMap((command) => ("names" in command ? command.names : [])))];
    };
    const heart = realGroups.byName("Heart");
    const wholeHeart = heart === undefined ? [] : realGroups.wholeMembers(heart).filter((name) => real.names.has(name));
    expect(wholeHeart.length).toBeGreaterThan(heart?.members.length ?? 0);
    expect(wholeHeart).toContain("Left coronary artery");
    expect(wholeHeart.every((name) => /\p{L}/u.test(name))).toBe(true);
    expect(new Set(wholeHeart.slice(0, heart?.members.length))).toEqual(new Set(heart?.members));
    expect(names("show the heart")).toEqual(wholeHeart);
    expect(names("isolate the rotator cuff")).toHaveLength(8);
    expect(names("show the left lung").sort()).toEqual(["Inferior lobe of left lung", "Superior lobe of left lung"]);
    expect(names("show the kneecap").sort()).toEqual(["Patella.l", "Patella.r"]);
    expect(names("show both clavicles").sort()).toEqual(["Clavicle.l", "Clavicle.r"]);
    expect(names("muestra el cráneo")).toHaveLength(realGroups.byName("Cranium")?.members.length ?? -1);
    expect(names("show the femor").sort()).toEqual(["Femur.l", "Femur.r"]);
    for (const name of names("show the skull")) expect(real.names.has(name)).toBe(true);
  });

  it.skipIf(!existsSync(glb))("every lay or clinical synonym of a group resolves to names of that group, raw names only", async () => {
    const real = await loadCatalog(glb);
    const realGroups = loadGroupIndex();
    let checked = 0;
    for (const synonym of LAY_SYNONYMS) {
      for (const target of synonym.targets) {
        const group = realGroups.byName(target);
        if (group === undefined) continue;
        const whole = realGroups.wholeMembers(group).filter((name) => real.names.has(name));
        for (const term of synonym.terms) {
          for (const verb of ["show the", "isolate the", "focus on the"]) {
            const analysis = analyseQuery(`${verb} ${term}`);
            const plan = planDeterministicCommand(analysis, real, resolveGroups(analysis, real, realGroups, aliases));
            const planned = [...new Set(plan?.commands.flatMap((command) => ("names" in command ? command.names : [])))];
            expect(planned.length, `${verb} ${term}`).toBeGreaterThan(0);
            expect(planned.every((name) => real.names.has(name)), `${verb} ${term}`).toBe(true);
            // The whole group, or only the raw structure of the group's own name (a lay name of a bone is the bone).
            const wholeSet = new Set(whole);
            expect(planned.every((name) => wholeSet.has(name)), `${verb} ${term}`).toBe(true);
            const ownStructure = whole.some((name) => name === target || name.replace(/\.[lrst]$/, "") === target);
            if (!ownStructure) expect(planned.length, `${verb} ${term}`).toBe(Math.min(whole.length, MAX_NAMES_PER_COMMAND));
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it.skipIf(!existsSync(glb))("a lay name of the larynx designates its cartilages, muscles and joints", async () => {
    const real = await loadCatalog(glb);
    const realGroups = loadGroupIndex();
    const analysis = analyseQuery("show the voice box");
    const resolution = resolveGroups(analysis, real, realGroups, aliases);
    expect(resolution.groups.map((group) => group.name)).toEqual(["Larynx"]);
    for (const part of ["Laryngeal cartilages", "Laryngeal muscles", "Laryngeal joints"]) {
      for (const member of realGroups.byName(part)?.members ?? []) expect(resolution.names, member).toContain(member);
    }
    expect(resolution.names).toContain("Epiglottis");
  });
});
