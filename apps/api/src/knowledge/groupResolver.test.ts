import { describe, expect, it } from "vitest";
import { BASE_GROUPS, BASE_NAMES, CUFF_PARTS, HEART_PARTS, LUNG_PARTS, makeGroup, makeGroupIndex } from "../__fixtures__/groups.js";
import { TA2_FIXTURE } from "../__fixtures__/ta2.js";
import type { SceneCommand } from "../commands.js";
import { Catalog, type CatalogItem } from "../glbCatalog.js";
import { buildAliasData, parseTa2Csv } from "./aliasData.js";
import { completeCommandsWithGroups, filterGroupBySide, groupMemberNames, nameSide, resolveGroups } from "./groupResolver.js";
import { buildKnowledgeIndex, resolveQuery } from "./resolver.js";

const TA2 = `${TA2_FIXTURE}\n"406;Cranium;Cranium;Crâne;Cráneo;Crânio;Cranio;x"\n"2000;Heart;Cor;Coeur;Corazón;Coração;Cuore;x"\n`;

function setup(names: string[] = BASE_NAMES, groups = BASE_GROUPS) {
  const groupIndex = makeGroupIndex(groups);
  const catalog = new Catalog(
    names.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })),
    groupIndex,
  );
  const aliases = buildAliasData(
    parseTa2Csv(TA2),
    names,
    "test",
    groups.flatMap((group) => [group.name, ...group.aliases]),
  );
  const index = buildKnowledgeIndex(names, aliases, undefined, groups);
  const resolve = (message: string) => {
    const resolution = resolveQuery(index, message);
    return { resolution, groups: resolveGroups(catalog, resolution) };
  };
  return { catalog, index, resolve };
}

describe("group concepts in the knowledge index", () => {
  const { resolve } = setup();

  it("expands a group name to every member", () => {
    expect(resolve("heart").resolution.rawNames.sort()).toEqual([...HEART_PARTS].sort());
  });

  it("matches group aliases and keeps multi-word group names whole", () => {
    expect(resolve("the rotator cuff").resolution.rawNames).toEqual(CUFF_PARTS);
  });

  it("applies laterality to a group, keeping unsided members", () => {
    expect(resolve("left lung").resolution.rawNames).toEqual(LUNG_PARTS.slice(0, 2));
  });

  it("resolves plurals, typos, lay synonyms and translations to the same group", () => {
    expect(resolve("hearts").resolution.rawNames.sort()).toEqual([...HEART_PARTS].sort());
    expect(resolve("heirt").resolution.rawNames.sort()).toEqual([...HEART_PARTS].sort());
    expect(resolve("kneecap").resolution.rawNames).toEqual(["Patella.l", "Patella.r"]);
    expect(resolve("corazón").resolution.rawNames.sort()).toEqual([...HEART_PARTS].sort());
    expect(resolve("muestra el cráneo").resolution.rawNames).toEqual(
      expect.arrayContaining(["Frontal bone.s", "Occipital bone.s", "Parietal bone.l", "Parietal bone.r"]),
    );
  });

  it("ignores group members that are not in the catalog", () => {
    const groups = [makeGroup({ id: "femur", name: "Femur", members: ["Femur.l", "Femur.r", "Not in model"] })];
    const { resolve: narrow } = setup(["Femur.l", "Femur.r"], groups);
    expect(narrow("femur").resolution.rawNames).toEqual(["Femur.l", "Femur.r"]);
  });
});

describe("resolveGroups", () => {
  const { resolve } = setup();

  it("returns the group with all members for exact group requests", () => {
    const [group, ...rest] = resolve("show the heart").groups;
    expect(rest).toEqual([]);
    expect(group).toMatchObject({ id: "heart", side: null });
    expect([...(group?.members ?? [])].sort()).toEqual([...HEART_PARTS].sort());
  });

  it("applies a parsed side and reports it", () => {
    const [group] = resolve("show the left lung").groups;
    expect(group).toMatchObject({ id: "left-lung", side: "left", members: LUNG_PARTS.slice(0, 2) });
    expect(resolve("show both clavicles").groups[0]).toMatchObject({ id: "clavicle", side: null, members: ["Clavicle.l", "Clavicle.r"] });
    expect(resolve("right clavicle").groups[0]?.members).toEqual(["Clavicle.r"]);
  });

  it("finds groups through typos and translations", () => {
    expect(resolve("show the femor").groups.map((group) => group.id)).toEqual(["femur"]);
    expect(resolve("muestra el cráneo").groups.map((group) => group.id)).toEqual(["cranium"]);
    expect(resolve("isolate the rotator cuff").groups.map((group) => group.id)).toEqual(["rotator-cuff-muscles"]);
  });

  it("does not match groups for words that are not exact group names", () => {
    expect(resolve("quantum entanglement").groups).toEqual([]);
  });

  it("drops a group when the request names a smaller part of it", () => {
    const { groups } = resolve("hide the left atrium of the heart");
    expect(groups.map((group) => group.id)).not.toContain("heart");
  });

  it("is deterministic", () => {
    expect(resolve("show the heart").groups).toEqual(resolve("show the heart").groups);
  });

  it("never truncates a large group", () => {
    const members = Array.from({ length: 1200 }, (_, i) => `Muscle ${i}.s`);
    const big = [makeGroup({ id: "muscular-system", name: "Muscular system", members })];
    const { resolve: wide } = setup(members, big);
    const { groups, resolution } = wide("muscular system");
    expect(groups[0]?.members).toEqual(members);
    expect(groupMemberNames(groups)).toHaveLength(1200);
    expect(resolution.rawNames).toHaveLength(200); // layer 2 alone keeps its own cap
  });
});

describe("nameSide / filterGroupBySide", () => {
  it("reads suffix, leading word and whole-word sides", () => {
    expect(nameSide("Femur.l")).toBe("left");
    expect(nameSide("Right atrium")).toBe("right");
    expect(nameSide("Inferior lobe of left lung")).toBe("left");
    expect(nameSide("Bronchus of left and right lung")).toBeNull();
    expect(nameSide("Aortic valve.s")).toBeNull();
  });

  it("keeps midline names and the requested side only", () => {
    const names = ["Heart.t", "Lobe of left lung", "Lobe of right lung", "Femur.r"];
    expect(filterGroupBySide(names, "left")).toEqual(["Heart.t", "Lobe of left lung"]);
    expect(filterGroupBySide(names, null)).toEqual(names);
  });
});

describe("completeCommandsWithGroups", () => {
  const { resolve } = setup();
  const heart = resolve("show the heart").groups;

  it("widens a partial command to the whole group without touching other commands", () => {
    const commands: SceneCommand[] = [
      { type: "isolate", names: ["Left atrium"] },
      { type: "show_all" },
      { type: "hide", names: ["Femur.l"] },
    ];
    const completed = completeCommandsWithGroups(commands, heart);
    expect(completed[0]).toMatchObject({ type: "isolate" });
    expect([...((completed[0] as { names: string[] }).names)].sort()).toEqual([...HEART_PARTS].sort());
    expect(completed[1]).toEqual({ type: "show_all" });
    expect(completed[2]).toEqual({ type: "hide", names: ["Femur.l"] });
  });

  it("leaves complete commands and unrelated groups alone", () => {
    const commands: SceneCommand[] = [{ type: "focus", names: [...HEART_PARTS] }];
    expect(completeCommandsWithGroups(commands, heart)).toEqual(commands);
    expect(completeCommandsWithGroups([{ type: "focus", names: ["Femur.l"] }], heart)).toEqual([{ type: "focus", names: ["Femur.l"] }]);
  });
});
