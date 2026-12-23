import { describe, expect, it } from "vitest";
import { gatherCandidates, handleChat, type ClaudeRunner } from "./assistant.js";
import { planDeterministicCommand } from "./deterministicCommand.js";
import { Catalog, type CatalogItem } from "./glbCatalog.js";
import { analyseQuery } from "./queryAnalysis.js";

const NAMES = [
  "Lens.l",
  "Lens.r",
  "Cochlea.l",
  "Cochlea.r",
  "Cochlear nerve.l",
  "Cochlear nerve.r",
  "Retina.l",
  "Retina.r",
  "Lateral patellar retinaculum.l",
  "Iris.l",
  "Iris.r",
  "Cornea.l",
  "Cornea.r",
  "Sclera.l",
  "Sclera.r",
  "Zonular fibres.l",
  "Zonular fibres.r",
  "Vitreous body.l",
  "Vitreous body.r",
  "Optic chiasm.s",
  "Malleus.l",
  "Malleus.r",
  "Incus.l",
  "Incus.r",
  "Stapes.l",
  "Stapes.r",
  "Palatine tonsil.l",
  "Palatine tonsil.r",
  "Thymus.s",
  "Jejunum",
  "Vermiform appendix",
  "Testis.l",
  "Testis.r",
  "Ureter.l",
  "Ureter.r",
  "Urethra",
  "Femur.l",
  "Femur.r",
];
const catalog = new Catalog(NAMES.map((name, meshIndex): CatalogItem => ({ name, meshIndex, parentName: null })));

function plan(message: string) {
  return planDeterministicCommand(analyseQuery(message), catalog);
}

describe("foreign names of eye, ear and organ structures", () => {
  it.each([
    ["montre le cristallin gauche", "focus", ["Lens.l"]],
    ["muestra el cristalino derecho", "focus", ["Lens.r"]],
    ["mostra il cristallino", "focus", ["Lens.l", "Lens.r"]],
    ["zeige die linse links", "focus", ["Lens.l"]],
    ["isole la cochlée droite", "isolate", ["Cochlea.r"]],
    ["aisla la cóclea izquierda", "isolate", ["Cochlea.l"]],
    ["zeige die schnecke rechts", "focus", ["Cochlea.r"]],
    ["affiche la rétine gauche", "focus", ["Retina.l"]],
    ["muestra la esclerótica derecha", "focus", ["Sclera.r"]],
    ["montre la cornée gauche", "focus", ["Cornea.l"]],
    ["montre le corps vitré droit", "focus", ["Vitreous body.r"]],
    ["muestra el cuerpo vítreo izquierdo", "focus", ["Vitreous body.l"]],
    ["affiche les fibres zonulaires gauches", "focus", ["Zonular fibres.l"]],
    ["montre le marteau gauche", "focus", ["Malleus.l"]],
    ["muestra el yunque derecho", "focus", ["Incus.r"]],
    ["mostra la staffa sinistra", "focus", ["Stapes.l"]],
    ["zeige den steigbügel", "focus", ["Stapes.l", "Stapes.r"]],
    ["montre l'amygdale droite", "focus", ["Palatine tonsil.r"]],
    ["muestra el timo", "focus", ["Thymus.s"]],
    ["muestra el yeyuno", "focus", ["Jejunum"]],
    ["mostra l'appendice", "focus", ["Vermiform appendix"]],
    ["muestra el testículo izquierdo", "focus", ["Testis.l"]],
    ["muestra la uretra", "focus", ["Urethra"]],
  ])("resolves %s to exact raw names", (message, type, names) => {
    const result = plan(message);
    expect(result?.command.type).toBe(type);
    const found = result?.commands.flatMap((command) => ("names" in command ? command.names : [])) ?? [];
    for (const name of names) expect(found).toContain(name);
    for (const name of found) expect(catalog.names.has(name)).toBe(true);
  });

  it("keeps the exact structure when the foreign word is a plural", () => {
    expect(plan("montre les cochlées gauche")?.command).toEqual({ type: "focus", names: ["Cochlea.l"] });
    expect(plan("affiche les cristallins")?.command).toEqual({ type: "focus", names: ["Lens.l", "Lens.r"] });
  });

  it("does not turn an English word that merely begins with a glossary stem into another structure", () => {
    const names = plan("show the retina")?.command;
    expect(names).toEqual({ type: "focus", names: ["Retina.l", "Retina.r"] });
  });
});

describe("compound requests mixing paired structures in another language", () => {
  it("keeps every pair of a both-sides list, whatever the word for view or the second verb", () => {
    for (const message of [
      "montre les deux cristallins et les deux cochlées, ensuite centre la vue sur la cochlée droite",
      "muestra ambos cristalinos y ambas cócleas, luego centra la vista en la cóclea izquierda",
      "zeige beide linsen und beide schnecken, dann zentriere die ansicht auf die linke schnecke",
      "show both lenses and both cochleae, then center the view on the left cochlea",
    ]) {
      const result = plan(message);
      const names = new Set(result?.commands.flatMap((command) => ("names" in command ? command.names : [])));
      expect([...names].sort(), message).toEqual(["Cochlea.l", "Cochlea.r", "Lens.l", "Lens.r"]);
    }
  });

  it("does not read the word for view as part of the structure", () => {
    for (const message of [
      "centre la vue sur la cochlée gauche",
      "centra la vista en la cóclea izquierda",
      "zentriere die ansicht auf die linke schnecke",
    ]) {
      const [phrase] = analyseQuery(message).phrases;
      expect(phrase?.side, message).toBe("l");
      expect(phrase?.concepts, message).toHaveLength(1);
      expect(plan(message)?.command, message).toEqual({ type: "focus", names: ["Cochlea.l"] });
    }
  });

  it("offers every requested pair as prompt candidates", () => {
    const names = gatherCandidates("montre les deux cristallins et les deux cochlées", catalog).map((item) => item.name);
    for (const name of ["Lens.l", "Lens.r", "Cochlea.l", "Cochlea.r"]) expect(names).toContain(name);
    for (const name of names) expect(catalog.names.has(name)).toBe(true);
  });

  it("only ever returns exact raw names when the model selects a subset", async () => {
    const runner: ClaudeRunner = () =>
      Promise.resolve(JSON.stringify({ reply: "ok", commands: [{ type: "focus", names: ["Cochlea.l", "Cochlea.r"] }] }));
    const outcome = await handleChat({ message: "montre les deux cristallins et les deux cochlées" }, catalog, runner);
    // The model's own selection is kept as given (never invented); the candidates it was shown contain the lens.
    for (const command of outcome.body.commands) {
      if ("names" in command) for (const name of command.names) expect(catalog.names.has(name)).toBe(true);
    }
  });

  it("builds all four names from the catalog when the model emits nothing", async () => {
    const empty: ClaudeRunner = () => Promise.resolve(JSON.stringify({ reply: "none", commands: [] }));
    const outcome = await handleChat({ message: "montre les deux cristallins et les deux cochlées" }, catalog, empty);
    expect([...outcome.body.matchedRawNames].sort()).toEqual(["Cochlea.l", "Cochlea.r", "Lens.l", "Lens.r"]);
  });
});
