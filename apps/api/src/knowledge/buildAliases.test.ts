import { describe, expect, it } from "vitest";
import { AliasIndex, parseAliasData } from "./aliasIndex.js";
import { aliasKey, compareStrings, isGenericKey, singularVariants, stemWord } from "./aliasText.js";
import { baseOfRawName, buildAliasData, parseTa2, serializeAliasData } from "./buildAliases.js";
import { LAY_SYNONYMS } from "./laySynonyms.js";
import { loadAliasIndex } from "./aliasIndex.js";

const CSV = [
  "\uFEFF",
  '"TA2ID;English;Latin;Français;Español;Portugues;Italiano;Parsi"',
  '"1;General terms;Termini generales;Termes généraux;Términos generales;Termos gerais;Termini generali;x"',
  '"2;Patella;Patella;Patella;Rótula;Patela;Rotula;y"',
  '"3;Body of sternum;Corpus sterni;Corps du sternum;Cuerpo del esternón;Corpo do esterno;Corpo dello sterno;z"',
  '"4;Sternum;Sternum;Sternum;Esternón;Esterno;Sterno;z"',
  '"5;Left;Sinister;Gauche;Izquierdo;Esquerda;Sinistro;w"',
  '"6;Nothing here;Nihil;Rien;Nada;Nada;Niente;w"',
].join("\n");
const RAW = ["Patella.l", "Patella.r", "Body of sternum", "Manubrium of sternum"];

describe("parseTa2", () => {
  it("reads the quoted semicolon records and skips the header", () => {
    const rows = parseTa2(CSV);
    expect(rows.map((row) => row.id)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(rows[1]?.terms).toMatchObject({ en: "Patella", es: "Rótula", fr: "Patella", it: "Rotula" });
  });
});

describe("buildAliasData", () => {
  const data = buildAliasData(parseTa2(CSV), RAW);

  it("keeps only terms that the model has, with their base names", () => {
    expect(data.terms.map((term) => term.en)).toEqual(["Patella", "Body of sternum", "Sternum"]);
    expect(data.terms[0]?.bases).toEqual(["Patella"]);
    expect(data.terms[2]?.bases).toEqual(["Body of sternum", "Manubrium of sternum"]);
  });

  it("maps every language to the term and drops generic keys", () => {
    expect(data.aliases["rotula"]).toEqual([0]);
    expect(data.aliases["cuerpo esternon"]).toEqual([1]);
    expect(data.aliases["esternon"]).toEqual([2]);
    expect(data.aliases["left"]).toBeUndefined();
    expect(data.aliases["gauche"]).toBeUndefined();
  });

  it("round-trips through the file format", () => {
    expect(parseAliasData(JSON.parse(serializeAliasData(data)))).toEqual(data);
  });

  it("is deterministic", () => {
    expect(serializeAliasData(buildAliasData(parseTa2(CSV), RAW))).toBe(serializeAliasData(data));
  });
});

describe("parseAliasData", () => {
  it("rejects an alias that points past the terms", () => {
    expect(() => parseAliasData({ version: 1, source: "", languages: [], terms: [], aliases: { x: [3] } })).toThrow();
  });
});

describe("AliasIndex", () => {
  it("adds synonyms for known targets and ignores unknown ones", () => {
    const data = buildAliasData(parseTa2(CSV), RAW);
    const index = new AliasIndex(data, [
      { terms: ["kneecap"], targets: ["Patella"] },
      { terms: ["ghost"], targets: ["No such term"] },
    ]);
    expect(index.lookup("kneecap")).toEqual([0]);
    expect(index.lookup("ghost")).toBeUndefined();
    expect(index.hasTerm("patella")).toBe(true);
  });
});

describe("text helpers", () => {
  it("builds accent-free keys without function words", () => {
    expect(aliasKey("Arteria de la Rodilla")).toBe("arteria rodilla");
    expect(baseOfRawName("Femur.l")).toBe("Femur");
    expect(baseOfRawName("Abdominal lymph nodes.g")).toBe("Abdominal lymph nodes.g");
  });

  it("folds plurals", () => {
    expect(singularVariants("rotulas")).toContain("rotula");
    expect(stemWord("bones")).toBe("bone");
    expect(stemWord("sinus")).toBe("sinus");
  });

  it("refuses keys that are short or only side / verb words", () => {
    expect(isGenericKey("ab")).toBe(true);
    expect(isGenericKey("left")).toBe(true);
    expect(isGenericKey("show left")).toBe(true);
    expect(isGenericKey("patella")).toBe(false);
  });
});

describe("compareStrings", () => {
  it("orders by code unit, independent of locale", () => {
    expect(compareStrings("a", "b")).toBe(-1);
    expect(compareStrings("b", "a")).toBe(1);
    expect(compareStrings("a", "a")).toBe(0);
    expect(["b", "B", "a", "é"].sort(compareStrings)).toEqual(["B", "a", "b", "é"]);
  });
});

describe("annotation stripping", () => {
  it("drops bracketed annotations without backtracking on unbalanced brackets", () => {
    const rows = parseTa2(
      ['"1;Patella (bone);Patella (os);Rotule (os);Rótula;Patela;Rotula;y"', '"2;Patella;Patella;Rotule;Rótula;Patela;Rotula;y"'].join("\n"),
    );
    const data = buildAliasData(rows, ["Patella.l"]);
    expect(Object.keys(data.aliases)).toContain("patella");
    const started = Date.now();
    buildAliasData(parseTa2(`"1;Patella;${"(".repeat(20000)};x;x;x;x;y"`), ["Patella.l"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("lay synonyms", () => {
  it("are well formed, and the ones whose structure the model has resolve", () => {
    const index = loadAliasIndex();
    for (const synonym of LAY_SYNONYMS) {
      expect(synonym.terms.length).toBeGreaterThan(0);
      expect(synonym.targets.length).toBeGreaterThan(0);
    }
    // A synonym whose target structure is absent from the model is inert; most must be live.
    const live = LAY_SYNONYMS.filter((synonym) => synonym.targets.some((target) => index.hasTerm(target)));
    expect(live.length).toBeGreaterThan(LAY_SYNONYMS.length / 2);
    for (const synonym of live) {
      for (const term of synonym.terms) expect(index.lookup(aliasKey(term)), term).toBeDefined();
    }
  });
});
