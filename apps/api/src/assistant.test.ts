import { describe, expect, it } from "vitest";
import { buildPrompt, extractTerms, gatherCandidates, handleChat, type ClaudeRunner } from "./assistant.js";
import { TA2_FIXTURE } from "./__fixtures__/ta2.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { buildAliasData, parseTa2Csv } from "./knowledge/aliasData.js";
import { buildKnowledgeIndex } from "./knowledge/resolver.js";

const NAMES = ["Femur.l", "Femur.r", "Patella.l", "Patella.r", "Clavicle.l", "Clavicle.r", "Trachea", "Heart.t"];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
const index = buildKnowledgeIndex(NAMES, buildAliasData(parseTa2Csv(TA2_FIXTURE), NAMES));

describe("extractTerms laterality", () => {
  it("no longer treats side words as search terms", () => {
    expect(extractTerms("show the left femur")).toEqual(["femur"]);
    expect(extractTerms("right and both femurs")).toEqual(["femurs", "femur"]);
    expect(extractTerms("fémur izquierdo")).toEqual(["femur"]);
    expect(extractTerms("femur left side")).toEqual(["femur"]);
  });
});

describe("gatherCandidates", () => {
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

describe("handleChat knowledge integration", () => {
  it("puts resolved candidates and parsed laterality in the prompt", async () => {
    const prompts: string[] = [];
    const runner: ClaudeRunner = (prompt) => {
      prompts.push(prompt);
      return Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "isolate", names: ["Patella.l", "Patella.r"] }] }));
    };
    const outcome = await handleChat({ message: "isolate my left kneecap" }, catalog, runner, index);
    expect(outcome.status).toBe(200);
    expect(prompts[0]).toContain('CANDIDATE_RAW_NAMES: ["Patella.l"]');
    expect(prompts[0]).toContain('PARSED_LATERALITY: "left"');
    expect(outcome.body.matchedRawNames).toEqual(["Patella.l", "Patella.r"]);
  });

  it("builds a default index from the catalog when none is supplied", async () => {
    const prompts: string[] = [];
    const runner: ClaudeRunner = (prompt) => {
      prompts.push(prompt);
      return Promise.resolve(JSON.stringify({ reply: "ok", commands: [] }));
    };
    await handleChat({ message: "show the right femur" }, catalog, runner);
    expect(prompts[0]).toContain('CANDIDATE_RAW_NAMES: ["Femur.r"]');
  });
});

describe("buildPrompt", () => {
  it("omits parser lines without a resolution", () => {
    expect(buildPrompt({ message: "hi" }, [])).not.toContain("PARSED_");
  });
});
