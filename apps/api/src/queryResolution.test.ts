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

describe("long compound words that merely begin with a glossary stem", () => {
  const compoundNames = [
    "Sternocleidomastoid.l",
    "Sternocleidomastoid.r",
    "Body of sternum",
    "Manubrium of sternum",
    "Cerebrospinal fluid.s",
    "Cerebrum.s",
    "Sternum.s",
  ];
  const compoundCatalog = new Catalog(compoundNames.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const compoundPlan = (message: string) => planDeterministicCommand(analyseQuery(message), compoundCatalog);

  it("does not translate a short glossary stem inside a long compound word", () => {
    const [phrase] = analyseQuery("show the sternocleidomastoid").phrases;
    expect(phrase?.concepts[0]).not.toContain("sternum");
    const [inflected] = analyseQuery("muestra el esternon").phrases;
    expect(inflected?.concepts[0]).toContain("sternum");
    const [plural] = analyseQuery("muestra los pulmones").phrases;
    expect(plural?.concepts[0]).toContain("lung");
  });

  it.each([
    ["show the left sternocleidomastoid", ["Sternocleidomastoid.l"]],
    ["show the right sternocleidomastoid", ["Sternocleidomastoid.r"]],
    ["show the left sternocleidomastiod", ["Sternocleidomastoid.l"]],
    ["show the right sternocleidomastoyd", ["Sternocleidomastoid.r"]],
    ["show the sternocleidomastiod", ["Sternocleidomastoid.l", "Sternocleidomastoid.r"]],
    ["show the sternum", ["Sternum.s"]],
  ])("resolves %s to the exact raw names", (message, names) => {
    expect(compoundPlan(message)?.command).toEqual({ type: "focus", names });
  });

  it("does not offer the sternum names for a misspelled compound word", () => {
    const names = gatherCandidates("show the left sternocleidomastiod", compoundCatalog).map((item) => item.name);
    expect(names[0]).toBe("Sternocleidomastoid.l");
    expect(names).not.toContain("Body of sternum");
    expect(names).not.toContain("Manubrium of sternum");
    for (const name of names) expect(compoundCatalog.names.has(name)).toBe(true);
  });
});

describe("foreign names of bones and limb segments", () => {
  const boneNames = [
    "Fibula.l",
    "Fibula.r",
    "Head of fibula.r",
    "Fibularis longus.r",
    "Tibia.l",
    "Tibia.r",
    "Radius.l",
    "Radius.r",
    "Ulna.l",
    "Ulna.r",
    "Clavicle.l",
    "Clavicle.r",
    "Scapula.l",
    "Scapula.r",
    "Hyoid bone.s",
    "Sacrum.s",
    "Coccyx.s",
    "Calcaneus.l",
    "Calcaneus.r",
  ];
  const boneCatalog = new Catalog(boneNames.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const bonePlan = (message: string) => planDeterministicCommand(analyseQuery(message), boneCatalog);

  it.each([
    ["isole le péroné droit", "isolate", ["Fibula.r"]],
    ["aisla el peroné izquierdo", "isolate", ["Fibula.l"]],
    ["mostra il perone destro", "focus", ["Fibula.r"]],
    ["zeige das wadenbein links", "focus", ["Fibula.l"]],
    ["muestra el peroné", "focus", ["Fibula.l", "Fibula.r"]],
    ["cache le tibia gauche", "hide", ["Tibia.l"]],
    ["muestra el radio derecho", "focus", ["Radius.r"]],
    ["isole le cubitus gauche", "isolate", ["Ulna.l"]],
    ["muestra la clavícula derecha", "focus", ["Clavicle.r"]],
    ["isole l'omoplate gauche", "isolate", ["Scapula.l"]],
    ["aisla el hioides", "isolate", ["Hyoid bone.s"]],
    ["muestra el sacro", "focus", ["Sacrum.s"]],
    ["montre le coccyx", "focus", ["Coccyx.s"]],
    ["aisla el calcáneo derecho", "isolate", ["Calcaneus.r"]],
  ])("resolves %s to exact raw names", (message, type, names) => {
    expect(bonePlan(message)?.command).toEqual({ type, names });
  });

  it("translates the word and keeps the laterality out of the concepts", () => {
    const [phrase] = analyseQuery("isole le péroné droit").phrases;
    expect(phrase?.side).toBe("r");
    expect(phrase?.concepts).toHaveLength(1);
    expect(phrase?.concepts[0]).toContain("fibula");
    expect(sideOfToken("perone")).toBeNull();
  });

  it("still translates a misspelled foreign bone name and offers exact candidates", () => {
    expect(bonePlan("isole le peronee droit")?.command).toEqual({ type: "isolate", names: ["Fibula.r"] });
    const names = gatherCandidates("isole le péroné droit", boneCatalog).map((item) => item.name);
    expect(names[0]).toBe("Fibula.r");
    for (const name of names) expect(boneCatalog.names.has(name)).toBe(true);
  });
});

describe("misspelled, phonetic and foreign requests", () => {
  const typoNames = [
    "Gastrocnemius.l",
    "Gastrocnemius.r",
    "Lateral head of gastrocnemius.r",
    "Pituitary gland.s",
    "Brachial plexus.l",
    "Brachial plexus.r",
    "Brachialis.r",
    "Hippocampus.l",
    "Hippocampus.r",
    "Patella.l",
    "Patella.r",
    "Femur.l",
    "Femur.r",
    "Cerebellum.s",
    "Liver.s",
    "Descending part of trapezius muscle.l",
    "Descending part of trapezius muscle.r",
  ];
  const typoCatalog = new Catalog(typoNames.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const typoPlan = (message: string) => planDeterministicCommand(analyseQuery(message), typoCatalog);

  it.each([
    ["isolate the gastrocnemeus", "isolate", ["Gastrocnemius.l", "Gastrocnemius.r"]],
    ["focus on the pitutary gland", "focus", ["Pituitary gland.s"]],
    ["show the brakial plexis on the right", "focus", ["Brachial plexus.r"]],
    ["aisla la rotula isquierda", "isolate", ["Patella.l"]],
    ["isolate the hipocampus", "isolate", ["Hippocampus.l", "Hippocampus.r"]],
    ["focus on the cerebelum", "focus", ["Cerebellum.s"]],
    ["hide the lyver", "hide", ["Liver.s"]],
    ["aisla el femur izqiuerdo", "isolate", ["Femur.l"]],
    ["muestra la rotula derecha", "focus", ["Patella.r"]],
  ])("resolves %s", (message, type, names) => {
    expect(typoPlan(message)?.command).toEqual({ type, names });
  });

  it("builds a fade_others command for a fade-everything-except request, whatever the spelling", () => {
    expect(typoPlan("fade everything except the hipocampus")?.command).toEqual({
      type: "fade_others",
      names: ["Hippocampus.l", "Hippocampus.r"],
    });
    expect(typoPlan("fade everything except the right femur")?.command).toEqual({ type: "fade_others", names: ["Femur.r"] });
    expect(typoPlan("atenua todo excepto el hipocampo izquierdo")?.command).toEqual({
      type: "fade_others",
      names: ["Hippocampus.l"],
    });
  });

  it("still leaves other exclusions to the model, and does not guess unrelated words", () => {
    expect(detectIntent(tokenize("hide everything except the heart"))).toBeNull();
    expect(typoPlan("show everything except the liver")).toBeNull();
    expect(typoPlan("focus on the quadriceps")).toBeNull();
    expect(typoPlan("focus on the zzzzzzzz")).toBeNull();
  });

  it("reads misspelled laterality words", () => {
    const [phrase] = analyseQuery("aisla la rotula isquierda").phrases;
    expect(phrase?.side).toBe("l");
    expect(analyseQuery("show the femur derecga").phrases[0]?.side).toBe("r");
    expect(analyseQuery("show the lung").phrases[0]?.side).toBeNull();
  });

  it.each([
    "show both femurs",
    "show both femurs please",
    "focus on both sides of the femur",
    "muestra ambos fémures",
    "muestra el fémur de ambos lados",
    "zeige beide femur",
    "show the bilateral femur",
    "show the left and right femur",
    "show the left femur and the right femur",
    "show both feemurs",
  ])("returns the left and the right name for a both-sides request: %s", (message) => {
    expect(plan(message)?.command).toEqual({ type: "focus", names: ["Femur.l", "Femur.r"] });
  });

  it("does not turn a both-sides word into a concept or a side filter", () => {
    const [phrase] = analyseQuery("show both femurs").phrases;
    expect(phrase?.side).toBeNull();
    expect(phrase?.concepts).toHaveLength(1);
    expect(analyseQuery("show the left and right femur").phrases.map((p) => p.side)).toEqual([null]);
    expect(analyseQuery("show the left femur and the right heart").phrases.map((p) => p.side)).toEqual(["l", "r"]);
    expect(analyseQuery("show the left femur").phrases[0]?.side).toBe("l");
  });

  it("combines a both-sides word with a misspelled structure", () => {
    const both = ["Descending part of trapezius muscle.l", "Descending part of trapezius muscle.r"];
    expect(typoPlan("show both trapezious muscles")?.command).toEqual({ type: "focus", names: both });
    expect(typoPlan("isolate the right trapezious muscle")?.command).toEqual({
      type: "isolate",
      names: ["Descending part of trapezius muscle.r"],
    });
  });

  it("offers the corrected names as prompt candidates, always exact raw names", () => {
    const names = gatherCandidates("show the brakial plexis on the right", typoCatalog).map((item) => item.name);
    expect(names[0]).toBe("Brachial plexus.r");
    for (const name of names) expect(typoCatalog.names.has(name)).toBe(true);
  });

  it("falls back to the catalog when the model emits nothing for a misspelled request", async () => {
    const empty: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "No match.", commands: [] }));
    const outcome = await handleChat({ message: "focus on the pitutary gland" }, typoCatalog, empty);
    expect(outcome.body.commands).toEqual([{ type: "focus", names: ["Pituitary gland.s"] }]);
    const faded = await handleChat({ message: "fade everything except the hipocampus" }, typoCatalog, empty);
    expect(faded.body.commands).toEqual([{ type: "fade_others", names: ["Hippocampus.l", "Hippocampus.r"] }]);
  });
});
