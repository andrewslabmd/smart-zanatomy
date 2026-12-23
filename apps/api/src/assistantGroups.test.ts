import { describe, expect, it } from "vitest";
import {
  MAX_PROMPT_GROUP_NAMES,
  buildPrompt,
  gatherCandidates,
  handleChat,
  promptGroups,
  resolveRequestGroups,
  type ClaudeRunner,
  type Knowledge,
} from "./assistant.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { buildGroupData, parseHierarchyDump } from "./knowledge/buildGroups.js";
import { GroupIndex } from "./knowledge/groupIndex.js";
import { GROUP_SYNONYMS } from "./knowledge/groupSynonyms.js";
import { analyseQuery } from "./queryAnalysis.js";

const HAND = Array.from({ length: 700 }, (_, index) => `Hand bone ${String(index).padStart(3, "0")}.l`);
const CUFF = ["Infraspinatus muscle.l", "Infraspinatus muscle.r", "Supraspinatus muscle.l", "Supraspinatus muscle.r"];
const NAMES = [...CUFF, "Femur.l", "Femur.r", "Patella.l", "Patella.r", ...HAND];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const dump = parseHierarchyDump({
  roots: [
    { name: "Rotator cuff muscles", objects: CUFF, children: [] },
    { name: "Hand", objects: HAND, children: [] },
  ],
  objects: [],
});
const knowledge: Knowledge = {
  aliases: loadAliasIndex(),
  groups: new GroupIndex(buildGroupData(dump, new Set(NAMES)), GROUP_SYNONYMS),
};
const empty: ClaudeRunner = async () => JSON.stringify({ reply: "ok", commands: [] });

describe("candidate construction with groups", () => {
  it("lists every member of a resolved group, beyond the loose candidate budget", () => {
    const names = gatherCandidates("show the hand", catalog, knowledge).map((item) => item.name);
    for (const name of HAND) expect(names).toContain(name);
    expect(names.length).toBeGreaterThan(80);
  });

  it("applies the laterality of the request to the group members", () => {
    const names = gatherCandidates("isolate the left rotator cuff", catalog, knowledge).map((item) => item.name);
    expect(names).toContain("Infraspinatus muscle.l");
    expect(names).not.toContain("Infraspinatus muscle.r");
  });

  it("keeps the loose candidates within their budget when no group applies", () => {
    expect(gatherCandidates("show the femur", catalog, knowledge).length).toBeLessThanOrEqual(80);
  });
});

describe("prompt construction", () => {
  it("carries every member name of a resolved group verbatim", () => {
    const groups = resolveRequestGroups(analyseQuery("isolate the rotator cuff"), catalog, knowledge);
    const prompt = buildPrompt({ message: "isolate the rotator cuff" }, [], groups.groups);
    expect(prompt).toContain("RESOLVED_GROUPS");
    for (const name of CUFF) expect(prompt).toContain(JSON.stringify(name));
    expect(prompt).toContain('"group":"Rotator cuff muscles"');
    expect(prompt).toContain('"total":4');
  });

  it("has an empty RESOLVED_GROUPS list without groups (backwards compatible call)", () => {
    expect(buildPrompt({ message: "hello" }, ["Femur.l"])).toContain("RESOLVED_GROUPS: []");
  });

  it("lists a sample of a huge group and flags it", () => {
    const groups = resolveRequestGroups(analyseQuery("show the hand"), catalog, knowledge).groups;
    expect(groups[0]?.names).toHaveLength(HAND.length);
    expect(HAND.length).toBeGreaterThan(MAX_PROMPT_GROUP_NAMES);
    const [entry] = promptGroups(groups) as { names: string[]; total: number; sampleOnly?: boolean }[];
    expect(entry?.sampleOnly).toBe(true);
    expect(entry?.total).toBe(HAND.length);
    expect(entry?.names.length).toBeLessThan(MAX_PROMPT_GROUP_NAMES);
  });
});

describe("handleChat with groups", () => {
  it("builds the command with every member when the model emits nothing, past the old 500 limit", async () => {
    const outcome = await handleChat({ message: "isolate the hand" }, catalog, empty, knowledge);
    const [command] = outcome.body.commands;
    expect(command?.type).toBe("isolate");
    expect(command && "names" in command ? command.names : []).toHaveLength(HAND.length);
    expect(new Set(outcome.body.matchedRawNames)).toEqual(new Set(HAND));
  });

  it("completes a model answer that copied only some members of the group", async () => {
    const runner: ClaudeRunner = async () =>
      JSON.stringify({ reply: "ok", commands: [{ type: "isolate", names: ["Infraspinatus muscle.l"] }] });
    const outcome = await handleChat({ message: "isolate the rotator cuff" }, catalog, runner, knowledge);
    const [command] = outcome.body.commands;
    expect(command && "names" in command ? [...command.names].sort() : []).toEqual([...CUFF].sort());
  });

  it("turns the model's fade_others + focus on a shown group into one isolate of every member", async () => {
    const runner: ClaudeRunner = async () =>
      JSON.stringify({
        reply: "ok",
        commands: [
          { type: "fade_others", names: ["Infraspinatus muscle.l"] },
          { type: "focus", names: ["Infraspinatus muscle.l"] },
        ],
      });
    const outcome = await handleChat({ message: "show the rotator cuff" }, catalog, runner, knowledge);
    expect(outcome.body.commands).toHaveLength(1);
    const [command] = outcome.body.commands;
    expect(command?.type).toBe("isolate");
    expect(command && "names" in command ? [...command.names].sort() : []).toEqual([...CUFF].sort());
  });

  it("tells the model to isolate whole groups rather than fade the body around them", () => {
    expect(buildPrompt({ message: "show the heart" }, [])).toContain("whole group of RESOLVED_GROUPS");
  });

  it("passes the resolved groups to the model", async () => {
    let seen = "";
    await handleChat({ message: "show the rotator cuff" }, catalog, async (prompt) => {
      seen = prompt;
      return JSON.stringify({ reply: "ok", commands: [] });
    }, knowledge);
    for (const name of CUFF) expect(seen).toContain(JSON.stringify(name));
  });

  it("keeps the response contract: invented names are still rejected", async () => {
    const runner: ClaudeRunner = async () =>
      JSON.stringify({ reply: "ok", commands: [{ type: "show", names: ["Not a real name"] }] });
    const outcome = await handleChat({ message: "tell me about nothing" }, catalog, runner, knowledge);
    expect(outcome.body.commands).toEqual([]);
    expect(outcome.body.unmatchedNames).toEqual(["Not a real name"]);
  });
});
