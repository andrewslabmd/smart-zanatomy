import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { makeTempDir } from "../__fixtures__/buildGlb.js";
import { TA2_FIXTURE } from "../__fixtures__/ta2.js";
import { buildAliasData, emptyAliasData, parseTa2Csv, serializeAliasData } from "./aliasData.js";
import { loadAliasData } from "./loader.js";

const dir = makeTempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("loadAliasData", () => {
  it("loads and validates a generated alias file", async () => {
    const data = buildAliasData(parseTa2Csv(TA2_FIXTURE), ["Femur.l", "Trachea"]);
    const file = path.join(dir, "aliases.json");
    writeFileSync(file, serializeAliasData(data));
    expect(await loadAliasData(file)).toEqual(data);
  });

  it("returns empty data when the file is missing", async () => {
    expect(await loadAliasData(path.join(dir, "missing.json"))).toBe(emptyAliasData);
  });

  it("rejects malformed or schema-invalid files", async () => {
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    await expect(loadAliasData(bad)).rejects.toThrow();
    writeFileSync(bad, JSON.stringify({ version: 99 }));
    await expect(loadAliasData(bad)).rejects.toThrow();
  });
});
