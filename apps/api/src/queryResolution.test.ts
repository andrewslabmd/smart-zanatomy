import { describe, expect, it } from "vitest";
import { extractTerms, gatherCandidates, handleChat, type ClaudeRunner } from "./assistant.js";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery, detectIntent, normalizeText, sideOfToken, tokenize } from "./queryAnalysis.js";

const NAMES = [
  "Inferior temporal gyrus.l",
  "Inferior temporal gyrus.r",
  "Middle temporal gyrus.l",
  "Middle temporal gyrus.r",
  "Superior temporal gyrus (Lateral part).l",
  "Superior temporal gyrus (Lateral part).r",
  "Superior temporal sulcus.r",
  "Superior vena cava",
  "Superior segmental artery of left lung",
  "Anterior basal segmental artery of right lung",
  "Lateral segmental artery of right lung",
  "Apical segmental bronchus of right lung (BI)",
  "Posterior segmental bronchus of right lung (BII)",
  "Apicoposterior segmental bronchus of left lung (BI+BII)",
  "Superior vein of right lung",
  "Anterior segment of eyeball.l",
  "Femur.l",
  "Femur.r",
  "Heart.t",
  "Left ventricle",
  "Right ventricle",
  "Right atrium",
  "Liver.s",
];

const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

function plan(message: string) {
  return planDeterministicCommand(analyseQuery(message), catalog);
}

describe("queryAnalysis", () => {
  it("normalises accents and tokenises", () => {
    expect(normalizeText("Pulmón Ñandú")).toBe("pulmon nandu");
    expect(tokenize("Pulmón derecho!")).toEqual(["pulmon", "derecho"]);
  });

  it.each([
    ["left", "l"],
    ["izquierdo", "l"],
    ["izquierda", "l"],
    ["gauche", "l"],
    ["links", "l"],
    ["right", "r"],
    ["derecho", "r"],
    ["derecha", "r"],
    ["droit", "r"],
    ["rechts", "r"],
    ["lung", null],
  ])("reads the laterality of %s", (token, side) => {
    expect(sideOfToken(token)).toBe(side);
  });

  it.each([
    ["focus on the heart", "focus"],
    ["show the heart", "focus"],
    ["muestra el corazón", "focus"],
    ["montre le coeur", "focus"],
    ["isolate the liver", "isolate"],
    ["show only the liver", "isolate"],
    ["aisla el hígado", "isolate"],
    ["hide the femur", "hide"],
    ["oculta el fémur", "hide"],
    ["fade the heart", "fade_others"],
  ])("detects the verb of %s", (message, intent) => {
    expect(detectIntent(tokenize(message))).toBe(intent);
  });

  it("detects no verb for questions and exclusions", () => {
    expect(detectIntent(tokenize("what does the heart do"))).toBeNull();
    expect(detectIntent(tokenize("show everything except the heart"))).toBeNull();
  });

  it("keeps laterality out of the concepts and splits entities", () => {
    const analysis = analyseQuery("show the left femur and the right heart");
    expect(analysis.phrases.map((phrase) => phrase.side)).toEqual(["l", "r"]);
    expect(analysis.phrases[0]?.concepts[0]).toContain("femur");
  });

  it("maps foreign anatomical words to English alternatives", () => {
    const [phrase] = analyseQuery("muestra los segmentos broncopulmonares del pulmón derecho").phrases;
    expect(phrase?.side).toBe("r");
    const alternatives = phrase?.concepts.flat() ?? [];
    expect(alternatives).toEqual(expect.arrayContaining(["segment", "segmental", "bronch", "lung"]));
  });
});

describe("Catalog phrase matching", () => {
  it("requires every concept and respects laterality, returning exact raw names", () => {
    const [phrase] = analyseQuery("focus on the right superior temporal gyrus").phrases;
    expect(phrase).toBeDefined();
    expect(catalog.resolvePhrase(phrase!, 60).map((item) => item.name)).toEqual([
      "Superior temporal gyrus (Lateral part).r",
    ]);
  });

  it("matches the same entity in another language", () => {
    const [phrase] = analyseQuery("muestra la circunvolución temporal superior izquierda").phrases;
    expect(catalog.resolvePhrase(phrase!, 60).map((item) => item.name)).toEqual([
      "Superior temporal gyrus (Lateral part).l",
    ]);
  });

  it("returns every sub-structure of a plural group on the requested side only", () => {
    const [phrase] = analyseQuery("muestra los segmentos broncopulmonares del pulmón derecho").phrases;
    expect(catalog.resolvePhrase(phrase!, 60).map((item) => item.name).sort()).toEqual([
      "Anterior basal segmental artery of right lung",
      "Apical segmental bronchus of right lung (BI)",
      "Lateral segmental artery of right lung",
      "Posterior segmental bronchus of right lung (BII)",
    ]);
  });

  it("uses name laterality words as well as .l/.r suffixes", () => {
    const [left] = analyseQuery("show the left ventricle").phrases;
    expect(catalog.resolvePhrase(left!, 60).map((item) => item.name)).toEqual(["Left ventricle"]);
    const [right] = analyseQuery("muestra el ventrículo derecho").phrases;
    expect(catalog.resolvePhrase(right!, 60).map((item) => item.name)).toEqual(["Right ventricle"]);
  });

  it("returns both sides when no laterality is given", () => {
    const [phrase] = analyseQuery("show the femur").phrases;
    expect(catalog.resolvePhrase(phrase!, 60).map((item) => item.name)).toEqual(["Femur.l", "Femur.r"]);
  });

  it("refuses phrases too generic to act on, and phrases that do not match completely", () => {
    const [generic] = analyseQuery("show superior").phrases;
    expect(catalog.resolvePhrase(generic!, 2)).toEqual([]);
    const [missing] = analyseQuery("show the right femur gyrus").phrases;
    expect(catalog.resolvePhrase(missing!, 60)).toEqual([]);
  });

  it("never returns a name that is not in the catalog", () => {
    for (const message of ["focus right lung segments", "izquierdo temporal", "show heart"]) {
      for (const phrase of analyseQuery(message).phrases) {
        for (const item of catalog.matchPhrase(phrase)) expect(catalog.names.has(item.item.name)).toBe(true);
      }
    }
  });

  it("puts fully matching names first among the prompt candidates", () => {
    const names = gatherCandidates("focus on the right superior temporal gyrus", catalog).map((item) => item.name);
    expect(names[0]).toBe("Superior temporal gyrus (Lateral part).r");
    expect(names).toContain("Superior temporal gyrus (Lateral part).l");
    expect(names.indexOf("Superior temporal gyrus (Lateral part).r")).toBeLessThan(
      names.indexOf("Inferior temporal gyrus.l"),
    );
  });

  it("finds candidates for non-English requests", () => {
    const names = gatherCandidates("muestra los segmentos broncopulmonares del pulmón derecho", catalog).map((item) => item.name);
    expect(names).toContain("Lateral segmental artery of right lung");
    expect(names).toContain("Apical segmental bronchus of right lung (BI)");
  });
});

describe("planDeterministicCommand", () => {
  it("builds a focus command from the catalog for an English request", () => {
    expect(plan("focus on the right superior temporal gyrus")?.command).toEqual({
      type: "focus",
      names: ["Superior temporal gyrus (Lateral part).r"],
    });
  });

  it("builds the right command type for each verb and language", () => {
    expect(plan("aisla el fémur izquierdo")?.command).toEqual({ type: "isolate", names: ["Femur.l"] });
    expect(plan("hide the heart")?.command).toEqual({ type: "hide", names: ["Heart.t"] });
    expect(plan("show only the liver")?.command).toEqual({ type: "isolate", names: ["Liver.s"] });
  });

  it("returns null without a verb, without a match or for exclusions", () => {
    expect(plan("what does the heart do")).toBeNull();
    expect(plan("show the quadriceps tendon")).toBeNull();
    expect(plan("show everything except the heart")).toBeNull();
  });
});

describe("handleChat deterministic fallback", () => {
  const empty: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "No matching structure.", commands: [] }));
  const invented: ClaudeRunner = () =>
    Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "focus", names: ["Invented gyrus.r"] }] }));

  it.each([
    ["focus on the right superior temporal gyrus", ["Superior temporal gyrus (Lateral part).r"]],
    ["muestra la circunvolución temporal superior derecha", ["Superior temporal gyrus (Lateral part).r"]],
  ])("answers %s even when the model emits nothing usable", async (message, names) => {
    for (const runner of [empty, invented]) {
      const outcome = await handleChat({ message }, catalog, runner);
      expect(outcome.status).toBe(200);
      expect(outcome.body.commands).toEqual([{ type: "focus", names }]);
      expect(outcome.body.matchedRawNames).toEqual(names);
      for (const command of outcome.body.commands) {
        if ("names" in command) for (const name of command.names) expect(catalog.names.has(name)).toBe(true);
      }
    }
  });

  it("keeps the model's own commands when it produced valid ones", async () => {
    const model: ClaudeRunner = () =>
      Promise.resolve(JSON.stringify({ reply: "done", commands: [{ type: "isolate", names: ["Heart.t"] }] }));
    const outcome = await handleChat({ message: "focus on the femur" }, catalog, model);
    expect(outcome.body.commands).toEqual([{ type: "isolate", names: ["Heart.t"] }]);
    expect(outcome.body.reply).toBe("done");
  });

  it("does not invent a command for a question", async () => {
    const outcome = await handleChat({ message: "what does the heart do" }, catalog, empty);
    expect(outcome.body.commands).toEqual([]);
    expect(outcome.body.reply).toBe("No matching structure.");
  });
});

describe("extractTerms", () => {
  it("strips accents instead of splitting words on them", () => {
    expect(extractTerms("pulmón")).toEqual(["pulmon"]);
  });
});
