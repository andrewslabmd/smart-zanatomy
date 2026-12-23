import { describe, expect, it } from "vitest";
import { buildPrompt, handleChat } from "./assistant.js";
import { Catalog } from "./glbCatalog.js";

const catalog = new Catalog([
  { name: "Midbrain.l", meshIndex: 0, parentName: null },
  { name: "Midbrain.r", meshIndex: 1, parentName: null },
  { name: "Femur.r", meshIndex: 2, parentName: null },
]);

describe("buildPrompt", () => {
  it("tells the model that parts of a named organ or region are a fit", () => {
    const prompt = buildPrompt({ message: "isolate the brain" }, ["Midbrain.l"]);
    expect(prompt).toContain("part, lobe, segment, subdivision or component");
    expect(prompt).toContain('CANDIDATE_RAW_NAMES: ["Midbrain.l"]');
    expect(prompt).toContain("USER: isolate the brain");
  });

  it("keeps the exact-name and no-fit rules", () => {
    const prompt = buildPrompt({ message: "x" }, []);
    expect(prompt).toContain("copied character-for-character");
    expect(prompt).toContain("return no commands for it");
  });
});

describe("handleChat", () => {
  it("passes lexical candidates to the model and returns only catalog names", async () => {
    let seen = "";
    const outcome = await handleChat({ message: "isolate the brain" }, catalog, async (prompt) => {
      seen = prompt;
      return JSON.stringify({ reply: "ok", commands: [{ type: "isolate", names: ["Midbrain.l", "Midbrain.r", "Not a mesh"] }] });
    });
    expect(seen).toContain("Midbrain.l");
    expect(seen).not.toContain("Femur.r");
    expect(outcome.status).toBe(200);
    expect(outcome.body.matchedRawNames).toEqual(["Midbrain.l", "Midbrain.r"]);
    expect(outcome.body.unmatchedNames).toEqual(["Not a mesh"]);
  });
});
