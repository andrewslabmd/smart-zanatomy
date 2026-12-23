import { describe, expect, it } from "vitest";
import { BASE_GROUPS, BASE_NAMES, HEART_PARTS, makeGroup, makeGroupIndex } from "./__fixtures__/groups.js";
import { chatResponseSchemaForTests } from "./__fixtures__/responseSchema.js";
import { TA2_FIXTURE } from "./__fixtures__/ta2.js";
import { buildPrompt, extractTerms, gatherCandidates, handleChat, type ClaudeRunner } from "./assistant.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { buildAliasData, parseTa2Csv } from "./knowledge/aliasData.js";
import { resolveGroups } from "./knowledge/groupResolver.js";
import { buildKnowledgeIndex, resolveQuery } from "./knowledge/resolver.js";

const items = (names: readonly string[]): CatalogItem[] => names.map((name, meshIndex) => ({ name, meshIndex, parentName: null }));

const NAMES = ["Femur.l", "Femur.r", "Patella.l", "Patella.r", "Clavicle.l", "Clavicle.r", "Trachea", "Heart.t"];
const catalog = new Catalog(items(NAMES));
const index = buildKnowledgeIndex(NAMES, buildAliasData(parseTa2Csv(TA2_FIXTURE), NAMES));

const okRunner =
  (commands: unknown[], seen?: string[]): ClaudeRunner =>
  (prompt) => {
    seen?.push(prompt);
    return Promise.resolve(JSON.stringify({ reply: "ok", commands }));
  };

describe("extractTerms laterality", () => {
  it("no longer treats side words as search terms", () => {
    expect(extractTerms("show the left femur")).toEqual(["femur"]);
    expect(extractTerms("right and both femurs")).toEqual(["femurs", "femur"]);
    expect(extractTerms("fémur izquierdo")).toEqual(["femur"]);
    expect(extractTerms("femur left side")).toEqual(["femur"]);
  });
});

describe("gatherCandidates without groups", () => {
  it("resolves synonyms and applies the parsed side", () => {
    const { names, resolution } = gatherCandidates("hide the left kneecap", catalog, index);
    expect(names).toEqual(["Patella.l"]);
    expect(resolution.laterality).toBe("left");
  });

  it("keeps both sides for plural and both", () => {
    expect(gatherCandidates("both clavicles", catalog, index).names).toEqual(["Clavicle.l", "Clavicle.r"]);
    expect(gatherCandidates("the femurs", catalog, index).names).toEqual(["Femur.l", "Femur.r"]);
  });

  it("tolerates typos and returns only catalog names", () => {
    const { names } = gatherCandidates("isolate the windpipe and the femr", catalog, index);
    expect(names).toEqual(["Trachea", "Femur.l", "Femur.r"]);
    for (const name of names) expect(catalog.names.has(name)).toBe(true);
  });

  it("keeps substring candidates for words the resolver does not know, filtered by side", () => {
    expect(gatherCandidates("heart", catalog, index).names).toEqual(["Heart.t"]);
  });
});

describe("group candidates (layer 3)", () => {
  const groupCatalog = new Catalog(items(BASE_NAMES), makeGroupIndex(BASE_GROUPS));
  const groupIndex = buildKnowledgeIndex(BASE_NAMES, undefined, undefined, BASE_GROUPS);

  it("expands requests through the layers to every member name", () => {
    const heart = gatherCandidates("show the heart", groupCatalog, groupIndex);
    expect([...heart.names].sort()).toEqual([...HEART_PARTS].sort());
    expect(heart.groups.map((group) => group.id)).toEqual(["heart"]);
    expect(gatherCandidates("isolate the rotator cuff", groupCatalog, groupIndex).groups[0]?.members).toHaveLength(4);
    expect(gatherCandidates("show the left lung", groupCatalog, groupIndex).names).toEqual([
      "Superior lobe of left lung",
      "Inferior lobe of left lung",
    ]);
    expect(gatherCandidates("show the kneecap", groupCatalog, groupIndex).names).toEqual(["Patella.l", "Patella.r"]);
    expect(gatherCandidates("show both clavicles", groupCatalog, groupIndex).names).toEqual(["Clavicle.l", "Clavicle.r"]);
    expect(gatherCandidates("show the femor", groupCatalog, groupIndex).names).toEqual(["Femur.l", "Femur.r"]);
  });

  it("is not limited by the 80-name loose candidate cap", () => {
    const members = Array.from({ length: 600 }, (_, i) => `Muscle ${i}.s`);
    const big = new Catalog(items(members), makeGroupIndex([makeGroup({ id: "muscular-system", name: "Muscular system", members })]));
    const bigIndex = buildKnowledgeIndex(members, undefined, undefined, big.groups.groups);
    const gathered = gatherCandidates("show the muscular system", big, bigIndex);
    expect(gathered.names).toHaveLength(600);
    expect(gathered.groups[0]?.members).toEqual(members);
  });

  it("only returns exact catalog names", () => {
    const stale = new Catalog(
      items(["Femur.l"]),
      makeGroupIndex([makeGroup({ id: "femur", name: "Femur", members: ["Femur.l", "Femur.r"] })]),
    );
    const staleIndex = buildKnowledgeIndex(stale.names, undefined, undefined, stale.groups.groups);
    expect(gatherCandidates("femur", stale, staleIndex).names).toEqual(["Femur.l"]);
  });

  it("builds a default index with the catalog groups when none is supplied", async () => {
    const seen: string[] = [];
    await handleChat({ message: "show the heart" }, groupCatalog, okRunner([], seen));
    expect(seen[0]).toContain("RESOLVED_GROUPS:");
    for (const name of HEART_PARTS) expect(seen[0]).toContain(JSON.stringify(name));
  });
});

describe("buildPrompt with groups", () => {
  it("omits parser and group lines without a resolution", () => {
    const prompt = buildPrompt({ message: "hi" }, []);
    expect(prompt).not.toContain("PARSED_");
    expect(prompt).not.toContain("RESOLVED_GROUPS: ");
  });

  it("lists every member of a resolved group once, outside the loose candidates", () => {
    const groupCatalog = new Catalog(items(BASE_NAMES), makeGroupIndex(BASE_GROUPS));
    const groupIndex = buildKnowledgeIndex(BASE_NAMES, undefined, undefined, BASE_GROUPS);
    const { names, resolution, groups } = gatherCandidates("show the heart", groupCatalog, groupIndex);
    const prompt = buildPrompt({ message: "show the heart" }, names, resolution, groups);
    const line = prompt.split("\n").find((l) => l.startsWith("RESOLVED_GROUPS: "));
    const parsed = JSON.parse((line ?? "").slice("RESOLVED_GROUPS: ".length)) as { id: string; count: number; members: string[] }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.id).toBe("heart");
    expect([...(parsed[0]?.members ?? [])].sort()).toEqual([...HEART_PARTS].sort());
    expect(prompt).toContain("CANDIDATE_RAW_NAMES: []");
    expect(prompt).toContain("from a RESOLVED_GROUPS members list");
  });

  it("summarises groups beyond the prompt budget with a sample and a count", () => {
    const members = Array.from({ length: 2000 }, (_, i) => `Muscle ${i}.s`);
    const bigCatalog = new Catalog(items(members), makeGroupIndex([makeGroup({ id: "muscular-system", name: "Muscular system", members })]));
    const bigIndex = buildKnowledgeIndex(members, undefined, undefined, bigCatalog.groups.groups);
    const { names, resolution, groups } = gatherCandidates("show the muscular system", bigCatalog, bigIndex);
    const prompt = buildPrompt({ message: "m" }, names, resolution, groups);
    const line = prompt.split("\n").find((l) => l.startsWith("RESOLVED_GROUPS: ")) ?? "";
    const [group] = JSON.parse(line.slice("RESOLVED_GROUPS: ".length)) as { count: number; members?: string[]; sample?: string[] }[];
    expect(group?.count).toBe(2000);
    expect(group?.members).toBeUndefined();
    expect(group?.sample).toHaveLength(20);
    expect(prompt.length).toBeLessThan(20_000);
  });
});

describe("handleChat with the knowledge layers", () => {
  it("puts resolved candidates and parsed laterality in the prompt", async () => {
    const prompts: string[] = [];
    const outcome = await handleChat(
      { message: "isolate my left kneecap" },
      catalog,
      okRunner([{ type: "isolate", names: ["Patella.l", "Patella.r"] }], prompts),
      index,
    );
    expect(outcome.status).toBe(200);
    expect(prompts[0]).toContain('CANDIDATE_RAW_NAMES: ["Patella.l"]');
    expect(prompts[0]).toContain('PARSED_LATERALITY: "left"');
    expect(outcome.body.matchedRawNames).toEqual(["Patella.l", "Patella.r"]);
  });

  it("builds a default index from the catalog when none is supplied", async () => {
    const prompts: string[] = [];
    await handleChat({ message: "show the right femur" }, catalog, okRunner([], prompts));
    expect(prompts[0]).toContain('CANDIDATE_RAW_NAMES: ["Femur.r"]');
  });

  it("completes a partial model answer to every member of the resolved group", async () => {
    const groupCatalog = new Catalog(items(BASE_NAMES), makeGroupIndex(BASE_GROUPS));
    const outcome = await handleChat({ message: "isolate the heart" }, groupCatalog, okRunner([{ type: "isolate", names: ["Left atrium"] }]));
    expect(outcome.status).toBe(200);
    const [command] = outcome.body.commands;
    expect(command?.type).toBe("isolate");
    expect([...(command as { names: string[] }).names].sort()).toEqual([...HEART_PARTS].sort());
    expect(outcome.body.unmatchedNames).toEqual([]);
    expect(chatResponseSchemaForTests.safeParse(outcome.body).success).toBe(true);
  });

  it("widens a command that names one member of the group the user asked for", async () => {
    const groupCatalog = new Catalog(items(BASE_NAMES), makeGroupIndex(BASE_GROUPS));
    const outcome = await handleChat({ message: "hide the femur" }, groupCatalog, okRunner([{ type: "hide", names: ["Femur.l"] }]));
    expect(outcome.body.commands).toEqual([{ type: "hide", names: ["Femur.l", "Femur.r"] }]);
  });

  it("carries a group larger than the old 500-name command limit in one valid command", async () => {
    const members = Array.from({ length: 900 }, (_, i) => `Muscle ${i}.s`);
    const bigCatalog = new Catalog(items(members), makeGroupIndex([makeGroup({ id: "muscular-system", name: "Muscular system", members })]));
    const outcome = await handleChat(
      { message: "isolate the muscular system" },
      bigCatalog,
      okRunner([{ type: "isolate", names: members.slice(0, 5) }]),
    );
    const [command] = outcome.body.commands;
    expect((command as { names: string[] }).names).toEqual(members);
    expect(outcome.body.matchedRawNames).toHaveLength(900);
  });

  it("resolveGroups reads the same resolution the prompt uses", () => {
    const groupCatalog = new Catalog(items(BASE_NAMES), makeGroupIndex(BASE_GROUPS));
    const groupIndex = buildKnowledgeIndex(BASE_NAMES, undefined, undefined, BASE_GROUPS);
    const resolution = resolveQuery(groupIndex, "show the heart");
    expect(resolveGroups(groupCatalog, resolution).map((group) => group.id)).toEqual(["heart"]);
  });
});
