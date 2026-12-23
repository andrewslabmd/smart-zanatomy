import { describe, expect, it } from "vitest";
import { TA2_FIXTURE } from "../__fixtures__/ta2.js";
import { aliasDataSchema, buildAliasData, parseTa2Csv, serializeAliasData } from "./aliasData.js";

describe("parseTa2Csv", () => {
  it("reads quoted semicolon rows, skips bad ids and keeps empty cells out", () => {
    const rows = parseTa2Csv(TA2_FIXTURE);
    expect(rows.map((row) => row.id)).toEqual([7, 8, 1129, 1168, 1360, 1361, 1390, 3213, 9999]);
    expect(rows.find((row) => row.id === 1360)?.names).toMatchObject({
      en: "Femur",
      la: "Os femoris",
      fr: "Fémur",
      es: "Hueso Fémur",
      pt: "Fêmur",
      it: "Femore",
    });
    expect(rows.find((row) => row.id === 1361)?.names).toEqual({ en: "Femur", la: "Femur duplicate" });
  });

  it("returns nothing for empty input", () => {
    expect(parseTa2Csv("")).toEqual([]);
    expect(parseTa2Csv("\n\n")).toEqual([]);
  });
});

describe("buildAliasData", () => {
  const rows = parseTa2Csv(TA2_FIXTURE);
  const raw = ["Femur.l", "Femur.r", "Patella.l", "Clavicle.r", "Trachea", "Unrelated structure.s"];
  const data = buildAliasData(rows, raw);

  it("keeps only structures that have a raw mesh and merges rows with one English name", () => {
    expect(data.entries.map((entry) => entry.names.en?.[0])).toEqual(["Clavicle", "Femur", "Patella", "Trachea"]);
    const femur = data.entries.find((entry) => entry.names.en?.[0] === "Femur");
    expect(femur?.ids).toEqual([1360, 1361]);
    expect(femur?.names.la).toEqual(["Os femoris", "Femur duplicate"]);
  });

  it("collects side words per side without non-Latin scripts", () => {
    expect(data.laterality.left).toEqual(["esquerda", "gauche", "izquierdo", "left", "sinister", "sinistro"]);
    expect(data.laterality.right).toEqual(["derecho", "destro", "dexter", "direito", "droite", "right"]);
  });

  it("is schema-valid, stable and round-trips through serialization", () => {
    expect(data.languages[0]).toBe("en");
    expect(data.languages).toEqual(expect.arrayContaining(["la", "fr", "es", "pt", "it", "fa"]));
    const text = serializeAliasData(data);
    expect(aliasDataSchema.parse(JSON.parse(text))).toEqual(data);
    expect(serializeAliasData(buildAliasData(rows, [...raw].reverse()))).toBe(text);
  });
});
