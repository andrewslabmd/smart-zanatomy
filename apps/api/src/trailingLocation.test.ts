import { describe, expect, it } from "vitest";
import { gatherCandidates, handleChat } from "./assistant.js";
import type { SceneCommand } from "./commands.js";
import { planDeterministicCommand, withSideView } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { buildGroupData, parseHierarchyDump } from "./knowledge/buildGroups.js";
import { GroupIndex } from "./knowledge/groupIndex.js";
import { resolveGroups } from "./knowledge/groupResolver.js";
import { GROUP_SYNONYMS } from "./knowledge/groupSynonyms.js";
import { analyseQuery } from "./queryAnalysis.js";

const NAMES = [
  "Long head of biceps brachii.l",
  "Long head of biceps brachii.r",
  "Short head of biceps brachii.l",
  "Short head of biceps brachii.r",
  "Brachialis muscle.l",
  "Brachialis muscle.r",
  "Femur.l",
  "Femur.r",
  "Tibia.l",
  "Tibia.r",
  "Heart.t",
];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const dump = parseHierarchyDump({
  roots: [{ name: "Biceps brachii", objects: NAMES.slice(0, 4), children: [] }],
  objects: [],
});
const groups = new GroupIndex(buildGroupData(dump, new Set(NAMES)), GROUP_SYNONYMS);
const aliases = loadAliasIndex();

const sides = (message: string) => analyseQuery(message).phrases.map((phrase) => phrase.side);

function plan(message: string) {
  const analysis = analyseQuery(message);
  return planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
}

const noLeft = (names: readonly string[] | undefined) => (names ?? []).every((name) => !name.endsWith(".l"));

describe("a side that locates the last structure of a list applies to the whole list", () => {
  it.each([
    "Show the femur and the tibia on the right leg",
    "show the femur and the tibia of the right leg",
    "show the femur, the tibia in the right leg",
    "muestra el fémur y la tibia en la pierna derecha",
    "montre le fémur et le tibia de la jambe droite",
  ])("gives every structure the side: %s", (message) => {
    expect(sides(message)).toEqual(["r", "r"]);
  });

  it("keeps the other side for the left", () => {
    expect(sides("show the femur and the tibia on the left leg")).toEqual(["l", "l"]);
  });

  it("covers three structures", () => {
    expect(sides("show the femur, the heart and the tibia on the right leg")).toEqual(["r", "r", "r"]);
  });

  it("returns only right-side raw names for each structure of the list", () => {
    const names = plan("Show the biceps brachii and the brachialis on the right side")?.command;
    expect(names && "names" in names ? names.names : []).toEqual(
      expect.arrayContaining(["Long head of biceps brachii.r", "Short head of biceps brachii.r", "Brachialis muscle.r"]),
    );
    expect(noLeft(names && "names" in names ? names.names : undefined)).toBe(true);
    for (const name of names && "names" in names ? names.names : []) expect(catalog.names.has(name)).toBe(true);
  });

  it("offers only right-side raw names as prompt candidates for the arm wording", () => {
    const candidates = gatherCandidates("Show the biceps brachii and the brachialis on the right arm", catalog).map((item) => item.name);
    expect(candidates).toEqual(expect.arrayContaining(["Brachialis muscle.r", "Long head of biceps brachii.r"]));
    expect(noLeft(candidates)).toBe(true);
    for (const name of candidates) expect(catalog.names.has(name)).toBe(true);
  });

  it("reads the side of the arm request on both structures", () => {
    expect(sides("Show the biceps brachii and the brachialis on the right arm")).toEqual(["r", "r"]);
  });

  it("applies to the group resolution of the earlier structure", () => {
    const resolution = resolveGroups(analyseQuery("show the biceps brachii and the brachialis on the right arm"), catalog, groups, aliases);
    expect(resolution.names.length).toBeGreaterThan(0);
    expect(noLeft(resolution.names)).toBe(true);
  });
});

describe("sides that stay with their own structure", () => {
  it("keeps a side said before the structure on that structure alone", () => {
    expect(sides("show the femur and the right tibia")).toEqual([null, "r"]);
    expect(sides("show the left femur and the tibia on the right leg")).toEqual(["l", "r"]);
  });

  it("does not move a side backwards over a clause with its own verb", () => {
    expect(sides("hide the femur and show the tibia on the right leg")).toEqual([null, "r"]);
  });

  it("leaves structures that follow the located one alone", () => {
    expect(sides("show the tibia on the right leg and the femur")).toEqual(["r", null]);
  });

  it("does not widen a list when both sides are named", () => {
    expect(sides("show the femur and the tibia on both legs")).toEqual([null, null]);
  });

  it("keeps a plain side on a single structure", () => {
    expect(sides("show the right tibia")).toEqual(["r"]);
    expect(sides("show the tibia of the right leg")).toEqual(["r"]);
  });
});

describe("several structures asked on one side are framed from that side", () => {
  const commandsFor = (message: string) => {
    const analysis = analyseQuery(message);
    const planned = planDeterministicCommand(analysis, catalog, resolveGroups(analysis, catalog, groups, aliases));
    return { analysis, commands: planned?.commands ?? [] };
  };

  it("appends the view of the right side for a right-side list", () => {
    const { analysis, commands } = commandsFor("Show the biceps brachii and the brachialis on the right arm");
    const viewed = withSideView(commands, analysis);
    expect(viewed.slice(0, commands.length)).toEqual(commands);
    expect(viewed[viewed.length - 1]).toEqual({ type: "set_view", preset: "right" });
  });

  it("uses the left view for a left-side list", () => {
    const { analysis, commands } = commandsFor("show the femur and the tibia on the left leg");
    expect(withSideView(commands, analysis).pop()).toEqual({ type: "set_view", preset: "left" });
  });

  it.each([
    "show the right tibia",
    "show the femur and the tibia",
    "show the femur and the tibia on both legs",
    "show the left femur and the right tibia",
    "hide the femur and the tibia on the right leg",
  ])("leaves the commands alone: %s", (message) => {
    const { analysis, commands } = commandsFor(message);
    expect(withSideView(commands, analysis)).toEqual(commands);
  });

  it("leaves names without a side alone and keeps an existing view", () => {
    const analysis = analyseQuery("show the right femur and the right heart");
    const neutral: SceneCommand[] = [{ type: "focus", names: ["Heart.t", "Femur.r"] }];
    expect(withSideView(neutral, analysis)).toEqual(neutral);
    const viewed: SceneCommand[] = [{ type: "focus", names: ["Femur.r"] }, { type: "set_view", preset: "anterior" }];
    expect(withSideView(viewed, analysis)).toEqual(viewed);
  });
});

describe("the chat answer frames a one-sided list from its side", () => {
  it("ends the commands with the view of the side, on the fallback and on the model path", async () => {
    const message = "Show the biceps brachii and the brachialis on the right arm";
    const empty = () => Promise.resolve(JSON.stringify({ reply: "No match.", commands: [] }));
    const fallback = await handleChat({ message }, catalog, empty, { groups, aliases });
    expect(fallback.body.commands.at(-1)).toEqual({ type: "set_view", preset: "right" });
    const model = () =>
      Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "focus", names: ["Brachialis muscle.r"] }] }));
    const modelled = await handleChat({ message }, catalog, model, { groups, aliases });
    expect(modelled.body.commands.at(-1)).toEqual({ type: "set_view", preset: "right" });
    expect(noLeft(modelled.body.matchedRawNames)).toBe(true);
  });
});
