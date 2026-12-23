import { describe, expect, it } from "vitest";
import { aggregateResults, FIXED_RULER, lateralityOf, parseEvaluatorOutput, RESULT_MARKER, rulerNotWorse, scoreQuery, type EvalEntry, type EvalResponse } from "./ruler.js";

function entry(overrides: Partial<EvalEntry> = {}): EvalEntry {
  return {
    id: "t-1",
    bucket: "exact",
    query: "show the right femur",
    expectedCommandTypes: ["isolate", "focus", "show"],
    expectedTermsAny: ["femur"],
    minMatches: 1,
    requiredLaterality: "r",
    ...overrides,
  };
}

function response(names: string[], type = "isolate", unmatched: string[] = []): EvalResponse {
  return { commands: [{ type, names }], matchedRawNames: names, unmatchedNames: unmatched };
}

describe("FIXED_RULER", () => {
  it("has 25 queries across the 6 buckets with the documented sizes", () => {
    expect(FIXED_RULER).toHaveLength(25);
    const counts = new Map<string, number>();
    for (const item of FIXED_RULER) counts.set(item.bucket, (counts.get(item.bucket) ?? 0) + 1);
    expect(Object.fromEntries(counts)).toEqual({ exact: 4, groups: 6, synonyms: 5, multilingual: 4, typos: 3, laterality_and_compound: 3 });
    expect(new Set(FIXED_RULER.map((item) => item.id)).size).toBe(25);
  });

  it("hardens the deep-structure groups so partial matches and opaque show can never pass", () => {
    const byId = new Map(FIXED_RULER.map((item) => [item.id, item]));
    expect(byId.get("groups-1")).toMatchObject({ query: "show the heart", expectedCommandTypes: ["fade_others", "isolate"], minMatches: 6 });
    expect(byId.get("groups-2")).toMatchObject({ query: "isolate the brain", minMatches: 8 });
    expect(byId.get("groups-3")).toMatchObject({ query: "show the skull", expectedCommandTypes: ["fade_others", "isolate"], minMatches: 8 });
    expect(byId.get("groups-5")).toMatchObject({ query: "show the left lung", expectedCommandTypes: ["fade_others", "isolate"], minMatches: 4 });
    expect(byId.get("groups-6")).toMatchObject({ query: "isolate the rotator cuff", minMatches: 4 });
  });

  it("fails a heart answer that is an opaque show or only a couple of vessels", () => {
    const heart = FIXED_RULER.find((item) => item.id === "groups-1") as EvalEntry;
    const names = ["Heart.t", "Right atrium", "Left atrium", "Right ventricle", "Left ventricle", "Aortic valve"];
    expect(scoreQuery(heart, response(names, "show")).passed).toBe(false);
    expect(scoreQuery(heart, response(names, "focus")).passed).toBe(false);
    expect(scoreQuery(heart, response(names.slice(0, 2), "fade_others")).passed).toBe(false);
    expect(scoreQuery(heart, response(names, "fade_others")).passed).toBe(true);
  });
});

describe("lateralityOf", () => {
  it("reads suffixes and whole words", () => {
    expect(lateralityOf("Femur.l")).toBe("l");
    expect(lateralityOf("Femur.R")).toBe("r");
    expect(lateralityOf("Segmental artery of left lung")).toBe("l");
    expect(lateralityOf("Sternum")).toBeNull();
    expect(lateralityOf("Leftover tissue")).toBeNull();
  });
});

describe("scoreQuery", () => {
  it("passes an exact, correctly sided answer with perfect scores", () => {
    const result = scoreQuery(entry(), response(["Femur.r"]));
    expect(result).toMatchObject({ passed: true, precision: 1, recall: 1, f1: 1, matchedCount: 1, unmatchedCount: 0, reason: "ok" });
  });

  it("fails on wrong laterality", () => {
    const result = scoreQuery(entry(), response(["Femur.l"]));
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("wrong laterality");
  });

  it("fails when unmatched names are reported", () => {
    const result = scoreQuery(entry(), response(["Femur.r"], "isolate", ["Femur dexter"]));
    expect(result.passed).toBe(false);
    expect(result.unmatchedCount).toBe(1);
    expect(result.reason).toContain("unmatched");
  });

  it("fails when no command of the expected type carries names", () => {
    const result = scoreQuery(entry(), response(["Femur.r"], "hide"));
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("no valid");
    expect(scoreQuery(entry(), { commands: [], matchedRawNames: [], unmatchedNames: [] }).passed).toBe(false);
  });

  it("enforces minMatches and computes precision / recall / f1", () => {
    const group = entry({ expectedTermsAny: ["vastus", "rectus femoris"], minMatches: 3, requiredLaterality: null });
    const short = scoreQuery(group, response(["Vastus medialis muscle.l", "Rectus femoris muscle.l", "Gluteus maximus.l", "Sartorius.l"]));
    expect(short.matchedCount).toBe(2);
    expect(short.precision).toBe(0.5);
    expect(short.recall).toBeCloseTo(2 / 3);
    expect(short.f1).toBeCloseTo((2 * 0.5 * (2 / 3)) / (0.5 + 2 / 3));
    expect(short.reason).toContain("only 2 relevant");

    const enough = scoreQuery(group, response(["Vastus medialis muscle.l", "Rectus femoris muscle.l", "Vastus lateralis muscle.l"]));
    expect(enough.passed).toBe(true);
  });

  it("rejects over-broad answers through the precision floor", () => {
    const names = ["Femur.r", ...Array.from({ length: 9 }, (_, index) => `Other structure ${index}.r`)];
    const result = scoreQuery(entry(), response(names));
    expect(result.precision).toBeCloseTo(0.1);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("precision");
  });

  it("requires both sides for a 'both' request", () => {
    const both = entry({ query: "show both clavicles", expectedTermsAny: ["clavicle"], minMatches: 2, requiredLaterality: "both" });
    expect(scoreQuery(both, response(["Clavicle.l", "Clavicle.r"])).passed).toBe(true);
    const oneSide = scoreQuery(both, response(["Clavicle.l"]));
    expect(oneSide.passed).toBe(false);
    expect(oneSide.reason).toContain("both sides");
  });

  it("reports a model error as a failed query", () => {
    const result = scoreQuery(entry(), { commands: [], matchedRawNames: [], unmatchedNames: [], modelError: "rate limited" });
    expect(result).toMatchObject({ passed: false, reason: "model error: rate limited" });
  });
});

describe("aggregateResults", () => {
  it("aggregates pass rate, F1 and unmatched counts per bucket", () => {
    const pass = scoreQuery(entry({ bucket: "exact" }), response(["Femur.r"]));
    const fail = scoreQuery(entry({ id: "t-2", bucket: "typos" }), response(["Femur.r"], "isolate", ["x", "y"]));
    const summary = aggregateResults([pass, fail]);
    expect(summary).toMatchObject({ total: 2, passed: 1, passRate: 0.5, unmatchedCount: 2 });
    expect(summary.buckets.find((bucket) => bucket.bucket === "typos")).toMatchObject({ total: 1, passed: 0 });
    expect(aggregateResults([])).toMatchObject({ total: 0, passRate: 0, avgF1: 0 });
  });

  it("rulerNotWorse allows ties and improvements but not regressions", () => {
    const summary = { ...aggregateResults([]), passed: 10, avgF1: 0.5 };
    expect(rulerNotWorse(summary, undefined)).toBe(true);
    expect(rulerNotWorse(summary, { passed: 10, avgF1: 0.5 })).toBe(true);
    expect(rulerNotWorse(summary, { passed: 9, avgF1: 0.9 })).toBe(true);
    expect(rulerNotWorse(summary, { passed: 11, avgF1: 0.1 })).toBe(false);
    expect(rulerNotWorse(summary, { passed: 10, avgF1: 0.6 })).toBe(false);
  });
});

describe("parseEvaluatorOutput", () => {
  it("reads the marker line after noisy output and rejects output without it", () => {
    const payload = [{ id: "a", response: { commands: [{ type: "focus", names: ["Femur.r"] }], matchedRawNames: ["Femur.r"], unmatchedNames: [] } }];
    const parsed = parseEvaluatorOutput(`warning noise\n${RESULT_MARKER}${JSON.stringify(payload)}\n`);
    expect(parsed[0]?.response?.matchedRawNames).toEqual(["Femur.r"]);
    expect(() => parseEvaluatorOutput("nothing here")).toThrow();
  });
});
