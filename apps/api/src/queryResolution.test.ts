import { describe, expect, it } from "vitest";
import { extractTerms, gatherCandidates, handleChat, type ClaudeRunner } from "./assistant.js";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery, detectIntent, normalizeText, sideOfToken, tokenize, wordVariants } from "./queryAnalysis.js";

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
      expect(outcome.body.commands).toEqual([
        { type: "fade_others", names },
        { type: "focus", names },
      ]);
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
    expect(outcome.body.commands).toEqual([
      { type: "fade_others", names: ["Pituitary gland.s"] },
      { type: "focus", names: ["Pituitary gland.s"] },
    ]);
    const faded = await handleChat({ message: "fade everything except the hipocampus" }, typoCatalog, empty);
    expect(faded.body.commands).toEqual([{ type: "fade_others", names: ["Hippocampus.l", "Hippocampus.r"] }]);
  });
});

describe("compound requests: one verb and one selection per clause", () => {
  const nerveNames = [
    "Trigeminal nerve (V).l",
    "Trigeminal nerve (V).r",
    "Motor root of trigeminal nerve.l",
    "Motor root of trigeminal nerve.r",
    "Sensory root of trigeminal nerve.l",
    "Sensory root of trigeminal nerve.r",
    "Ophthalmic nerve.r",
    "Maxillary nerve.r",
    "Buccal nerve.r",
    "Facial nerve (VII).r",
    "Femur.l",
    "Femur.r",
    "Heart.t",
    "Liver.s",
    "Splenic vein",
    "Azygos vein",
  ];
  const nerveCatalog = new Catalog(nerveNames.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const nervePlan = (message: string) => planDeterministicCommand(analyseQuery(message), nerveCatalog);

  const trigeminal = { type: "isolate", names: ["Trigeminal nerve (V).r"] };
  const motorRoot = { type: "focus", names: ["Motor root of trigeminal nerve.r"] };
  const fadeMotorRoot = { type: "fade_others", names: motorRoot.names };

  it.each([
    "isoliere den rechten Nervus trigeminus und zoome dann auf seine motorische Wurzel",
    "isolate the right trigeminal nerve and then zoom on its motor root",
    "isolate the right trigeminal nerve, then zoom on its motor root",
    "aisla el nervio trigémino derecho y luego enfoca su raíz motora",
    "isole le nerf trigéminal droit puis zoome sur sa racine motrice",
  ])("gives each clause its own verb and resolves a part of the earlier entity: %s", (message) => {
    expect(nervePlan(message)?.commands).toEqual([trigeminal, fadeMotorRoot, motorRoot]);
    expect(nervePlan(message)?.command).toEqual(trigeminal);
  });

  it("reads a pronoun as a part of the previous entity and keeps its laterality", () => {
    const phrases = analyseQuery("isolate the left trigeminal nerve then zoom on its sensory root").phrases;
    expect(phrases.map((phrase) => phrase.intent)).toEqual(["isolate", "focus"]);
    expect(phrases[1]?.side).toBe("l");
    expect(phrases[1]?.context).toEqual(phrases[0]?.concepts);
    expect(nervePlan("isolate the left trigeminal nerve then zoom on its sensory root")?.commands).toEqual([
      { type: "isolate", names: ["Trigeminal nerve (V).l"] },
      { type: "fade_others", names: ["Sensory root of trigeminal nerve.l"] },
      { type: "focus", names: ["Sensory root of trigeminal nerve.l"] },
    ]);
  });

  it("falls back to the phrase alone when no name fits the earlier entity as well", () => {
    expect(nervePlan("show the heart and then isolate its femur")?.commands).toEqual([
      { type: "fade_others", names: ["Heart.t"] },
      { type: "focus", names: ["Heart.t"] },
      { type: "isolate", names: ["Femur.l", "Femur.r"] },
    ]);
  });

  const heartThenHideLiver = [
    { type: "fade_others", names: ["Heart.t"] },
    { type: "focus", names: ["Heart.t"] },
    { type: "hide", names: ["Liver.s"] },
  ];

  it.each([
    ["show the heart and hide the liver", heartThenHideLiver],
    ["muestra el corazón y oculta el hígado", heartThenHideLiver],
    ["hide the heart and the liver", [{ type: "hide", names: ["Heart.t", "Liver.s"] }]],
    ["show only the heart and the liver", [{ type: "isolate", names: ["Heart.t", "Liver.s"] }]],
    ["show the heart and the liver only", [{ type: "isolate", names: ["Heart.t", "Liver.s"] }]],
  ])("does not apply one verb to every entity of: %s", (message, commands) => {
    expect(nervePlan(message)?.commands).toEqual(commands);
  });

  describe("an entity together with a named part of it", () => {
    const arteryNames = [
      "Iliolumbar artery.l",
      "Iliolumbar artery.r",
      "Lumbar branch of iliolumbar artery.l",
      "Lumbar branch of iliolumbar artery.r",
      "Iliac branch of iliolumbar artery.l",
      "Lumbar arteries",
      "Femur.l",
    ];
    const arteryCatalog = new Catalog(arteryNames.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
    const arteryPlan = (message: string) => planDeterministicCommand(analyseQuery(message), arteryCatalog);
    const both = [{ type: "isolate", names: ["Iliolumbar artery.l", "Lumbar branch of iliolumbar artery.l"] }];

    it.each([
      "isoliere die linke Arteria iliolumbalis zusammen mit ihrem Ramus lumbalis",
      "isolate the left iliolumbar artery together with its lumbar branch",
      "isolate the left iliolumbar artery along with its lumbar branch",
      "isolate the left iliolumbar artery as well as its lumbar branch",
      "isolate the left iliolumbar artery with its lumbar branch",
      "isolate the left iliolumbar artery including its lumbar branch",
      "aísla la arteria iliolumbar izquierda junto con su rama lumbar",
      "isoliere die linke Arteria iliolumbalis samt ihrem Ramus lumbalis",
      "isoliere die linke Arteria iliolumbalis mit ihrem Ramus lumbalis",
    ])("selects the entity and its part: %s", (message) => {
      expect(arteryPlan(message)?.commands).toEqual(both);
    });

    it("reads a together-with connective as a phrase boundary and the pronoun as a part of the first entity", () => {
      const phrases = analyseQuery("isoliere die linke Arteria iliolumbalis zusammen mit ihrem Ramus lumbalis").phrases;
      expect(phrases).toHaveLength(2);
      expect(phrases[1]?.side).toBe("l");
      expect(phrases[1]?.context).toEqual(phrases[0]?.concepts);
    });

    it("keeps the connective words out of the plain term search", () => {
      const terms = extractTerms("isoliere die linke Arteria iliolumbalis zusammen mit ihrem Ramus lumbalis");
      for (const word of ["zusammen", "mit", "ihrem"]) expect(terms).not.toContain(word);
    });

    it("maps Latin adjective endings onto the English raw-name words", () => {
      expect(wordVariants("lumbalis")).toEqual(expect.arrayContaining(["lumbar"]));
      expect(wordVariants("iliolumbalis")).toEqual(expect.arrayContaining(["iliolumbar"]));
      expect(wordVariants("scapularis")).toContain("scapular");
      expect(wordVariants("opticus")).toContain("optic");
    });

    it("does not split a plain 'with' that is not followed by a possessive", () => {
      expect(analyseQuery("show the iliolumbar artery with the femur").phrases).toHaveLength(1);
    });

    it("builds both names from the catalog when the model returns only the part", async () => {
      const onlyPart: ClaudeRunner = () =>
        Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "isolate", names: ["Lumbar branch of iliolumbar artery.l"] }] }));
      const outcome = await handleChat(
        { message: "isoliere die linke Arteria iliolumbalis zusammen mit ihrem Ramus lumbalis" },
        arteryCatalog,
        onlyPart,
      );
      expect(outcome.body.matchedRawNames).toEqual(expect.arrayContaining(["Lumbar branch of iliolumbar artery.l"]));
      for (const name of outcome.body.matchedRawNames) expect(arteryCatalog.names.has(name)).toBe(true);
    });
  });

  it("keeps a single command for a single-verb request", () => {
    const planned = nervePlan("isolate the right trigeminal nerve");
    expect(planned?.commands).toEqual([trigeminal]);
    expect(planned?.command).toEqual(trigeminal);
  });

  it("does not offer unrelated structures as prompt candidates", () => {
    const names = gatherCandidates(
      "isoliere den rechten Nervus trigeminus und zoome dann auf seine motorische Wurzel",
      nerveCatalog,
    ).map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(["Trigeminal nerve (V).r", "Motor root of trigeminal nerve.r"]));
    expect(names).not.toContain("Splenic vein");
    expect(names).not.toContain("Azygos vein");
    expect(names).not.toContain("Ophthalmic nerve.r");
    expect(names).not.toContain("Buccal nerve.r");
    for (const name of names) expect(nerveCatalog.names.has(name)).toBe(true);
  });

  it("keeps verbs, pronouns, connectives and sides out of the plain term search", () => {
    const terms = extractTerms("isoliere den rechten Nervus trigeminus und zoome dann auf seine motorische Wurzel");
    for (const word of ["isoliere", "den", "rechten", "und", "zoome", "dann", "auf", "seine"]) {
      expect(terms).not.toContain(word);
    }
    expect(terms).toEqual(expect.arrayContaining(["nervus", "trigeminus", "motorische", "wurzel"]));
  });

  describe("model answers that select more than the request designates", () => {
    const overBroad: ClaudeRunner = () =>
      Promise.resolve(
        JSON.stringify({
          reply: "ok",
          commands: [
            { type: "isolate", names: ["Trigeminal nerve (V).r", "Ophthalmic nerve.r", "Maxillary nerve.r"] },
            {
              type: "focus",
              names: ["Motor root of trigeminal nerve.r", "Sensory root of trigeminal nerve.r", "Buccal nerve.r"],
            },
          ],
        }),
      );

    it("trims the selection to the structures the request names", async () => {
      const message = "isoliere den rechten Nervus trigeminus und zoome dann auf seine motorische Wurzel";
      const outcome = await handleChat({ message }, nerveCatalog, overBroad);
      expect(outcome.body.commands).toEqual([trigeminal, motorRoot]);
      expect([...outcome.body.matchedRawNames].sort()).toEqual([
        "Motor root of trigeminal nerve.r",
        "Trigeminal nerve (V).r",
      ]);
    });

    it("leaves the model alone when the request is not fully understood", async () => {
      const outcome = await handleChat({ message: "isolate the right trigeminal nerve and its branches" }, nerveCatalog, overBroad);
      expect(outcome.body.commands).toHaveLength(2);
      expect(outcome.body.matchedRawNames).toHaveLength(6);
    });

    it("never empties a command the model chose differently from the deterministic reading", async () => {
      const outcome = await handleChat({ message: "isolate the right trigeminal nerve" }, nerveCatalog, () =>
        Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "isolate", names: ["Facial nerve (VII).r"] }] })),
      );
      expect(outcome.body.commands).toEqual([{ type: "isolate", names: ["Facial nerve (VII).r"] }]);
    });

    it("builds both commands from the catalog when the model emits nothing", async () => {
      const empty: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "No match.", commands: [] }));
      const outcome = await handleChat(
        { message: "isolate the right trigeminal nerve and then zoom on its motor root" },
        nerveCatalog,
        empty,
      );
      expect(outcome.body.commands).toEqual([trigeminal, fadeMotorRoot, motorRoot]);
      expect(outcome.body.matchedRawNames).toEqual([...trigeminal.names, ...motorRoot.names]);
    });
  });
});

describe("synonyms and qualifiers the raw names do not spell", () => {
  const raw = [
    "Adenohypophysis",
    "Neurohypophysis",
    "Insula (Subcentral gyrus and ant. and post. sulci*).l",
    "Insula (Subcentral gyrus and ant. and post. sulci*).r",
    "Circular sulcus of insula.l",
    "Circular sulcus of insula.r",
    "Short head of biceps brachii.l",
    "Short head of biceps brachii.r",
    "Biceps brachii.l",
    "Biceps brachii.r",
    "Femur.l",
    "Femur.r",
    "Middle temporal gyrus.l",
    "Middle temporal gyrus.r",
  ];
  const brain = new Catalog(raw.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const planBrain = (message: string) => planDeterministicCommand(analyseQuery(message), brain);

  it.each([
    ["isolate the anterior pituitary", ["Adenohypophysis"]],
    ["isolate the anterior lobe of the pituitary gland", ["Adenohypophysis"]],
    ["isole l'hypophyse antérieure", ["Adenohypophysis"]],
    ["aísla la hipófisis anterior", ["Adenohypophysis"]],
    ["isola l'ipofisi anteriore", ["Adenohypophysis"]],
    ["isolate the posterior pituitary", ["Neurohypophysis"]],
    ["aisla la hipófisis posterior", ["Neurohypophysis"]],
    ["isolate the pituitary", ["Adenohypophysis", "Neurohypophysis"]],
    ["aisla la hipófisis", ["Adenohypophysis", "Neurohypophysis"]],
  ])("reads a compound term as the one raw name that spells it: %s", (message, names) => {
    const result = planBrain(message);
    expect(result?.command.type).toBe("isolate");
    expect([...((result?.command as { names: string[] }).names)].sort()).toEqual(names);
  });

  it("does not turn a lone qualifier or organ word into a compound", () => {
    const [phrase] = analyseQuery("isolate the anterior").phrases;
    expect(brain.resolvePhrase(phrase!, 60)).toEqual([]);
    const [other] = analyseQuery("isolate the pituitary").phrases;
    expect(other?.concepts).toHaveLength(1);
  });

  it.each([
    ["isolate the short gyri of the left insula", ["Insula (Subcentral gyrus and ant. and post. sulci*).l"]],
    ["isole les gyrus courts de l'insula gauche", ["Insula (Subcentral gyrus and ant. and post. sulci*).l"]],
    ["aísla los giros cortos de la ínsula derecha", ["Insula (Subcentral gyrus and ant. and post. sulci*).r"]],
    ["isolate the long gyri of the insula", [
      "Insula (Subcentral gyrus and ant. and post. sulci*).l",
      "Insula (Subcentral gyrus and ant. and post. sulci*).r",
    ]],
  ])("drops a qualifier no name carries when the rest designates the structure: %s", (message, names) => {
    const result = planBrain(message);
    expect(result?.command.type).toBe("isolate");
    expect([...((result?.command as { names: string[] }).names)].sort()).toEqual(names);
    for (const name of names) expect(brain.names.has(name)).toBe(true);
  });

  it("keeps a qualifier that some name satisfies", () => {
    const [phrase] = analyseQuery("show the short head of the left biceps brachii").phrases;
    expect(brain.resolvePhrase(phrase!, 60).map((item) => item.name)).toEqual(["Short head of biceps brachii.l"]);
  });

  it("never drops a non-qualifier concept, nor treats a relaxed reading as an exact entity", () => {
    const [missing] = analyseQuery("show the right femur gyrus").phrases;
    expect(brain.resolvePhrase(missing!, 60)).toEqual([]);
    const [relaxed] = analyseQuery("show the short gyri of the left insula").phrases;
    expect(brain.resolvePhrase(relaxed!, 60)).toHaveLength(1);
    expect(brain.resolveExactEntity(relaxed!, 60)).toEqual([]);
  });

  it("never relaxes a phrase made only of qualifiers", () => {
    expect(planBrain("isolate the long anterior")).toBeNull();
  });
});

describe("clinical abbreviations and eponyms", () => {
  const raw = [
    "Anterior interventricular artery",
    "Septal branches of anterior interventricular artery",
    "Posterior interventricular artery",
    "Circumflex artery of heart",
    "Circumflex scapular artery.l",
    "Left coronary artery",
    "Right coronary artery",
    "Right inferolateral branch of right coronary artery",
    "Inferior vena cava (abdominal part)",
    "Inferior vena cava (thoracic part)",
    "Superior vena cava",
    "Lateral caval nodes",
    "Opercular part of inferior frontal gyrus.l",
    "Opercular part of inferior frontal gyrus.r",
    "Triangular part of inferior frontal gyrus.l",
    "Triangular part of inferior frontal gyrus.r",
    "Orbital part of  inferior frontal gyrus.l",
    "Inferior frontal sulcus.l",
    "Anterior cruciate ligament.l",
    "Anterior cruciate ligament.r",
    "Posterior cruciate ligament.l",
    "Fibular collateral ligament.l",
    "Calcaneal tendon.l",
    "Calcaneal tendon.r",
    "Internal carotid artery.l",
    "External carotid artery.l",
    "Left common carotid artery",
    "Right common carotid artery",
  ];
  const clinical = new Catalog(raw.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const planClinical = (message: string) => planDeterministicCommand(analyseQuery(message), clinical);
  const namesOfPlan = (message: string) => [...((planClinical(message)?.command as { names: string[] } | undefined)?.names ?? [])].sort();

  it.each([
    ["isolate the LAD", "isolate", ["Anterior interventricular artery"]],
    ["fade everything except the IVC", "fade_others", ["Inferior vena cava (abdominal part)", "Inferior vena cava (thoracic part)"]],
    ["show the SVC", "focus", ["Superior vena cava"]],
    ["isolate the LCx", "isolate", ["Circumflex artery of heart"]],
    ["isolate the RCA", "isolate", ["Right coronary artery"]],
    ["isolate the LCA", "isolate", ["Left coronary artery"]],
    ["hide the ICA", "hide", ["Internal carotid artery.l"]],
    ["isolate the right CCA", "isolate", ["Right common carotid artery"]],
    ["isolate the left ACL", "isolate", ["Anterior cruciate ligament.l"]],
    ["isolate the right ACL", "isolate", ["Anterior cruciate ligament.r"]],
    ["show the PCL", "focus", ["Posterior cruciate ligament.l"]],
    ["isolate the LCL", "isolate", ["Fibular collateral ligament.l"]],
    ["isolate the Achilles tendon", "isolate", ["Calcaneal tendon.l", "Calcaneal tendon.r"]],
  ])("resolves an abbreviation to the raw names that spell it out: %s", (message, type, names) => {
    expect(planClinical(message)?.command.type).toBe(type);
    expect(namesOfPlan(message)).toEqual(names);
    for (const name of names) expect(clinical.names.has(name)).toBe(true);
  });

  it.each([
    "fade everything except Broca's area in the left hemisphere",
    "fade everything except Broca area on the left side",
    "fade everything except the left Brocas area",
  ])("reads an eponym as the union of the structures it spans, on the requested side: %s", (message) => {
    const plan = planClinical(message);
    expect(plan?.commands).toHaveLength(1);
    expect(plan?.command.type).toBe("fade_others");
    expect(namesOfPlan(message)).toEqual([
      "Opercular part of inferior frontal gyrus.l",
      "Triangular part of inferior frontal gyrus.l",
    ]);
  });

  it("gives both sides of an eponym when no side is requested", () => {
    expect(namesOfPlan("isolate Broca's area")).toHaveLength(4);
  });

  it("treats 'hemisphere' as a side noun, not as a structure word", () => {
    const analysis = analyseQuery("isolate the left hemisphere of the femur");
    expect(analysis.phrases).toHaveLength(1);
    expect(analysis.phrases[0]?.side).toBe("l");
    expect(analysis.phrases[0]?.concepts).toHaveLength(1);
  });

  it("lets the model's invented names fall back to the abbreviation reading", async () => {
    const runner: ClaudeRunner = async () => JSON.stringify({ reply: "ok", commands: [{ type: "isolate", names: ["LAD"] }] });
    const outcome = await handleChat({ message: "isolate the LAD" }, clinical, async (prompt) => {
      expect(prompt).toContain("Anterior interventricular artery");
      return runner(prompt);
    });
    expect(outcome.body.commands).toEqual([{ type: "isolate", names: ["Anterior interventricular artery"] }]);
  });

  it("offers the expanded entities as model candidates", () => {
    const names = gatherCandidates("isolate the IVC", clinical).map((item) => item.name);
    expect(names).toContain("Inferior vena cava (abdominal part)");
  });
});

describe("model answers that select only part of what the request designates", () => {
  const lungNames = [
    "Superior lobe of left lung",
    "Inferior lobe of left lung",
    "Superior vein of left lung",
    "Inferior vein of left lung",
    "Left main bronchus",
    "Superior lobe of right lung",
    "Femur.l",
  ];
  const lungCatalog = new Catalog(lungNames.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));
  const answer = (type: string, names: string[]): ClaudeRunner => () => Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type, names }] }));
  const leftLung = ["Superior lobe of left lung", "Inferior lobe of left lung", "Superior vein of left lung", "Inferior vein of left lung"];

  it("completes the selection from the catalog when the model names only some of the designated structures", async () => {
    const outcome = await handleChat({ message: "show the left lung" }, lungCatalog, answer("fade_others", leftLung.slice(0, 2)));
    expect(outcome.body.commands).toEqual([{ type: "fade_others", names: expect.arrayContaining(leftLung) }]);
    expect(outcome.body.matchedRawNames).toHaveLength(4);
    for (const name of outcome.body.matchedRawNames) expect(lungCatalog.names.has(name)).toBe(true);
  });

  it("leaves a command alone when it holds a name outside the designated set", async () => {
    const names = ["Superior lobe of left lung", "Left main bronchus"];
    const outcome = await handleChat({ message: "show the left lung" }, lungCatalog, answer("fade_others", names));
    expect(outcome.body.commands).toEqual([{ type: "fade_others", names }]);
  });

  it("leaves the model alone for a request with several entities", async () => {
    const names = ["Superior lobe of left lung"];
    const outcome = await handleChat({ message: "show the left lung and the femur" }, lungCatalog, answer("focus", names));
    expect(outcome.body.commands).toEqual([{ type: "focus", names }]);
  });

  it("keeps commands without names untouched", async () => {
    const runner: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "show_all" }] }));
    const outcome = await handleChat({ message: "show the left lung" }, lungCatalog, runner);
    expect(outcome.body.commands.some((command) => command.type === "show_all")).toBe(true);
  });
});
