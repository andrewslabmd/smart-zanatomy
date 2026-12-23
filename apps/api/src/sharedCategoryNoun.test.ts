import { describe, expect, it } from "vitest";
import { handleChat, type ClaudeRunner, type Knowledge } from "./assistant.js";
import { planDeterministicCommand, withSideView } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { EMPTY_GROUP_DATA, GroupIndex } from "./knowledge/groupIndex.js";
import { analyseQuery } from "./queryAnalysis.js";

const NAMES = [
  "Temporalis muscle.l",
  "Temporalis muscle.r",
  "Temporal bone.l",
  "Temporal bone.r",
  "Zygomaticus major muscle.l",
  "Zygomaticus major muscle.r",
  "Zygomaticus minor muscle.l",
  "Zygomaticus minor muscle.r",
  "Radial artery.l",
  "Radial artery.r",
  "Ulnar artery.l",
  "Ulnar artery.r",
  "Radial nerve.l",
  "Radial nerve.r",
  "Femur.l",
  "Femur.r",
  "Biceps brachii muscle.l",
  "Biceps brachii muscle.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const knowledge: Knowledge = {
  aliases: loadAliasIndex(),
  groups: new GroupIndex(EMPTY_GROUP_DATA, []),
};

const concepts = (message: string) => analyseQuery(message).phrases.map((phrase) => phrase.concepts.map((concept) => concept[0]));
const planned = (message: string) =>
  [...new Set(planDeterministicCommand(analyseQuery(message), catalog)?.commands.flatMap((c) => ("names" in c ? c.names : [])))].sort();

describe("a plural category noun closing a coordination is shared by its members", () => {
  it("copies the noun to the earlier clause", () => {
    expect(concepts("show the temporalis and zygomaticus major muscles")).toEqual([
      ["temporalis", "muscles"],
      ["zygomaticus", "major", "muscles"],
    ]);
  });

  it("shares it through a whole list", () => {
    expect(concepts("show the temporalis, femur and zygomaticus major muscles").map((c) => c.at(-1))).toEqual(["muscles", "muscles", "muscles"]);
  });

  it.each([
    ["fade everything except the temporalis and zygomaticus major muscles on the right side", ["Temporalis muscle.r", "Zygomaticus major muscle.r"]],
    ["isolate the radial and ulnar arteries on the left side", ["Radial artery.l", "Ulnar artery.l"]],
    ["hide the temporalis and zygomaticus major muscles", ["Temporalis muscle.l", "Temporalis muscle.r", "Zygomaticus major muscle.l", "Zygomaticus major muscle.r"]],
  ])("resolves every member to its raw name: %s", (message, names) => {
    expect(planned(message)).toEqual([...names].sort());
  });

  it("keeps the side of the request on every member", () => {
    expect(analyseQuery("isolate the temporalis and zygomaticus major muscles on the right side").phrases.map((p) => p.side)).toEqual(["r", "r"]);
  });

  it("does not share a singular noun, a noun with another verb, or a noun the clause already has", () => {
    expect(concepts("show the femur and the biceps muscle")).toEqual([["femur"], ["biceps", "muscle"]]);
    expect(concepts("show the femur, then hide the biceps muscles")).toEqual([["femur"], ["biceps", "muscles"]]);
    expect(concepts("show the radial nerve and ulnar arteries")).toEqual([["radial", "nerve"], ["ulnar", "arteries"]]);
  });

  it("frames a one-sided \"all but\" list from its side, so no faded tissue hides it", async () => {
    const message = "fade everything except the temporalis and zygomaticus major muscles on the right side";
    const analysis = analyseQuery(message);
    const commands = withSideView(planDeterministicCommand(analysis, catalog)?.commands ?? [], analysis);
    expect(commands[0]).toMatchObject({ type: "fade_others" });
    expect(commands.at(-1)).toEqual({ type: "set_view", preset: "right" });
    const left = analyseQuery("fade everything except the radial and ulnar arteries on the left side");
    expect(withSideView(planDeterministicCommand(left, catalog)?.commands ?? [], left).at(-1)).toEqual({ type: "set_view", preset: "left" });
  });

  it.each([
    "fade everything except the temporalis and zygomaticus major muscles",
    "fade everything except the right temporalis",
    "hide the temporalis and zygomaticus major muscles on the right side",
  ])("adds no view for an unsided, single or hiding request: %s", (message) => {
    const analysis = analyseQuery(message);
    const commands = planDeterministicCommand(analysis, catalog)?.commands ?? [];
    expect(withSideView(commands, analysis)).toEqual(commands);
  });

  it("keeps a model answer that names every member and views it from its side", async () => {
    const runner: ClaudeRunner = async () =>
      JSON.stringify({ reply: "ok", commands: [{ type: "fade_others", names: ["Zygomaticus major muscle.r", "Temporalis muscle.r"] }] });
    const outcome = await handleChat(
      { message: "Fade everything except the temporalis and zygomaticus major muscles on the right side" },
      catalog,
      runner,
      knowledge,
    );
    expect(outcome.body.commands).toEqual([
      { type: "fade_others", names: ["Zygomaticus major muscle.r", "Temporalis muscle.r"] },
      { type: "set_view", preset: "right" },
    ]);
  });
});
