import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isVisualPass,
  mimeTypeFor,
  parseVisionVerdict,
  resolveStaticFile,
  runVisualQaBatch,
  sanitizeFileToken,
  summarizeVisualBatch,
  VISUAL_CANARIES,
  type VisionVerdict,
  type VisualCheckResult,
} from "./visualQa.js";

const passVerdict: VisionVerdict = { verdict: "PASS", targetVisible: true, occludedByOuterTissue: false, anatomyCorrect: true, reason: "clear" };

function result(id: string, verdict: VisionVerdict): VisualCheckResult {
  return { queryId: id, queryText: id, screenshotPath: `/tmp/${id}.png`, pillText: "", commandsSummary: "", verdict, infra: false };
}

describe("VISUAL_CANARIES", () => {
  it("lists the six canaries with unique ids", () => {
    expect(VISUAL_CANARIES.map((item) => item.id)).toEqual(["heart-en", "brain-en", "skull-en", "rotator-cuff", "corazon-es", "femor-typo"]);
    for (const item of VISUAL_CANARIES) expect(item.expectedDescription.length).toBeGreaterThan(20);
  });
});

describe("parseVisionVerdict", () => {
  it("parses strict JSON, fenced JSON and JSON surrounded by prose", () => {
    const json = JSON.stringify(passVerdict);
    expect(parseVisionVerdict(json)).toEqual(passVerdict);
    expect(parseVisionVerdict(`\`\`\`json\n${json}\n\`\`\``)).toEqual(passVerdict);
    expect(parseVisionVerdict(`Here you go: ${json} done`)).toEqual(passVerdict);
  });

  it("normalises the verdict casing", () => {
    expect(parseVisionVerdict(JSON.stringify({ ...passVerdict, verdict: "pass" })).verdict).toBe("PASS");
    expect(parseVisionVerdict(JSON.stringify({ ...passVerdict, verdict: "maybe" })).verdict).toBe("FAIL");
  });

  it("falls back to FAIL for invalid, incomplete or missing JSON", () => {
    for (const text of ["", "no json here", "{not json}", JSON.stringify({ verdict: "PASS" }), "```json\n{broken\n```"]) {
      const parsed = parseVisionVerdict(text);
      expect(parsed.verdict).toBe("FAIL");
      expect(parsed.targetVisible).toBe(false);
      expect(isVisualPass(parsed)).toBe(false);
      expect(parsed.reason).not.toBe("");
    }
  });
});

describe("isVisualPass", () => {
  it("requires PASS and every finding to agree", () => {
    expect(isVisualPass(passVerdict)).toBe(true);
    expect(isVisualPass({ ...passVerdict, verdict: "FAIL" })).toBe(false);
    expect(isVisualPass({ ...passVerdict, targetVisible: false })).toBe(false);
    expect(isVisualPass({ ...passVerdict, occludedByOuterTissue: true })).toBe(false);
    expect(isVisualPass({ ...passVerdict, anatomyCorrect: false })).toBe(false);
  });
});

describe("summarizeVisualBatch", () => {
  it("counts honest passes and lists every failure, including a PASS contradicted by its findings", () => {
    const results = [
      result("a", passVerdict),
      result("b", { ...passVerdict, verdict: "FAIL", reason: "hidden" }),
      result("c", { ...passVerdict, occludedByOuterTissue: true }),
    ];
    const summary = summarizeVisualBatch(results);
    expect(summary.total).toBe(3);
    expect(summary.passed).toBe(1);
    expect(summary.failed.map((item) => item.queryId)).toEqual(["b", "c"]);
    expect(summarizeVisualBatch([])).toEqual({ total: 0, passed: 0, failed: [] });
  });
});

describe("sanitizeFileToken", () => {
  it("builds safe file-name slugs", () => {
    expect(sanitizeFileToken("shift-00-baseline")).toBe("shift-00-baseline");
    expect(sanitizeFileToken("../etc/passwd")).toBe("etc-passwd");
    expect(sanitizeFileToken("Heart EN!!")).toBe("heart-en");
    expect(sanitizeFileToken("***")).toBe("item");
    expect(sanitizeFileToken("a".repeat(200)).length).toBe(60);
  });
});

describe("static file helpers", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("serves existing files, falls back to index.html and never leaves the root", () => {
    dir = mkdtempSync(join(tmpdir(), "shift-static-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "assets", "app.js"), "1");
    expect(resolveStaticFile(dir, "/assets/app.js")).toBe(join(dir, "assets", "app.js"));
    expect(resolveStaticFile(dir, "/some/spa/route")).toBe(join(dir, "index.html"));
    expect(resolveStaticFile(dir, "/")).toBe(join(dir, "index.html"));
    // Traversal can never leave the root: it lands on the SPA fallback instead.
    expect(resolveStaticFile(dir, "/../../etc/passwd")).toBe(join(dir, "index.html"));
    expect(resolveStaticFile(dir, "/%2e%2e/%2e%2e/etc/passwd")).toBe(join(dir, "index.html"));
    expect(resolveStaticFile(dir, "../../etc/passwd")).toBeNull();
    expect(resolveStaticFile(dir, "/%E0%A4%A")).toBeNull();
    expect(resolveStaticFile(dir, "/a%00b")).toBeNull();
  });

  it("maps extensions to MIME types", () => {
    expect(mimeTypeFor("x/index.html")).toContain("text/html");
    expect(mimeTypeFor("a.JS")).toContain("javascript");
    expect(mimeTypeFor("m.glb")).toBe("model/gltf-binary");
    expect(mimeTypeFor("unknown.bin")).toBe("application/octet-stream");
  });
});

describe("runVisualQaBatch", () => {
  it("skips with a clear warning when Chrome is missing", async () => {
    const warnings: string[] = [];
    const outcome = await runVisualQaBatch(tmpdir(), join(tmpdir(), "shift-shots"), "step", "before", VISUAL_CANARIES, {
      chromePath: "/definitely/not/chrome",
      log: (message) => warnings.push(message),
    });
    expect(outcome).toMatchObject({ skipped: true, results: [] });
    expect(outcome.warning).toContain("Google Chrome not found");
    expect(warnings[0]).toContain("visual QA skipped");
  });

  it("skips when the app is not built", async () => {
    const empty = mkdtempSync(join(tmpdir(), "shift-nobuild-"));
    try {
      const outcome = await runVisualQaBatch(empty, join(empty, "shots"), "step", "after", [], { chromePath: process.execPath, log: () => undefined });
      expect(outcome.skipped).toBe(true);
      expect(outcome.warning).toContain("dist is missing");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
