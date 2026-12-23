import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkoutCommand,
  embedPngDataUri,
  escapeHtml,
  escapeMarkdownCell,
  formatCst,
  pairVisualChecks,
  renderHtml,
  renderMarkdown,
  summarize,
  writeMorningReport,
  type ReportData,
} from "./report.js";
import { ShiftStore, type BugRecord, type CheckpointRecord, type VisualCheckRecord } from "./store.js";

function visual(overrides: Partial<VisualCheckRecord> = {}): VisualCheckRecord {
  return {
    id: 1,
    runId: "run-1",
    stepName: "shift-00-baseline",
    queryId: "heart-en",
    queryText: "show the heart",
    phase: "before",
    screenshotPath: "/nonexistent/heart.png",
    pillText: "Heart.t +3",
    commandsSummary: "",
    verdict: "PASS",
    targetVisible: true,
    occluded: false,
    anatomyCorrect: true,
    reason: "the heart is clearly visible",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function checkpoint(overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    id: 1,
    runId: "run-1",
    stepName: "shift-00-baseline",
    gitSha: "abc",
    gitTag: "shift-00-baseline",
    rulerPassRate: 0.4,
    rulerPassed: 10,
    rulerTotal: 25,
    rulerAvgF1: 0.512,
    unmatchedCount: 3,
    edgeCasesPassed: 2,
    edgeCasesTotal: 5,
    sonarStatus: "OK",
    sonarIssues: 0,
    secretsCount: 0,
    promoted: true,
    summary: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function bug(overrides: Partial<BugRecord> = {}): BugRecord {
  return {
    id: 1,
    runId: "run-1",
    roundNum: 2,
    category: "typos_and_phonetic",
    queryText: "show the femor",
    failureReason: "0 matches",
    unmatched: [],
    returnedNames: [],
    status: "fixed",
    fixCommit: "0123456789abcdef",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const data: ReportData = {
  run: { runId: "run-1", startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T01:30:00.000Z", status: "completed" },
  checkpoints: [checkpoint(), checkpoint({ id: 2, stepName: "round-1", gitTag: "shift-04-round-1", promoted: false })],
  bugs: [bug(), bug({ id: 2, status: "open", fixCommit: null })],
  resumeCount: 1,
  visualChecks: [],
  accountRotations: 0,
};

describe("escaping", () => {
  it("escapes every HTML metacharacter", () => {
    expect(escapeHtml(`<script>alert("x")&'y'</script>`)).toBe("&lt;script&gt;alert(&quot;x&quot;)&amp;&#39;y&#39;&lt;/script&gt;");
  });

  it("escapes markdown cells", () => {
    expect(escapeMarkdownCell("a|b\nc`d")).toBe("a\\|b c'd");
  });

  it("only builds checkout commands for plain ref names", () => {
    expect(checkoutCommand("shift-01-layer1")).toBe("git checkout shift-01-layer1");
    expect(checkoutCommand("x; rm -rf /")).toBe("");
    expect(checkoutCommand(null)).toBe("");
  });
});

describe("summarize", () => {
  it("counts promoted, rolled back, bugs and duration", () => {
    expect(summarize(data)).toEqual({ durationMinutes: 90, promoted: 1, rolledBack: 1, bugsFound: 2, bugsFixed: 1 });
  });
});

describe("renderMarkdown", () => {
  const markdown = renderMarkdown(data);

  it("contains the summary, ruler table with checkout commands and the bug table", () => {
    expect(markdown).toContain("Run id: `run-1`");
    expect(markdown).toContain("Crash / resume count: 1");
    expect(markdown).toContain("`git checkout shift-00-baseline`");
    expect(markdown).toContain("`git checkout shift-04-round-1`");
    expect(markdown).toContain("10/25 (40%)");
    expect(markdown).toContain("| 2 | typos_and_phonetic | show the femor | 0 matches | fixed | 0123456789 |");
    expect(markdown).toContain("rolled back");
  });

  it("neutralises table-breaking input", () => {
    const evil = renderMarkdown({ ...data, bugs: [bug({ queryText: "a|b\nc" })] });
    expect(evil).toContain("a\\|b c");
  });
});

describe("renderHtml", () => {
  it("renders a dark page with copy-ready checkout commands", () => {
    const html = renderHtml(data);
    expect(html).toContain("color-scheme: dark");
    expect(html).toContain("<code>git checkout shift-04-round-1</code>");
    expect(html).toContain("max-width: 1180px");
    expect(html).toContain("show the femor");
  });

  it("escapes all dynamic values (no XSS)", () => {
    const html = renderHtml({
      ...data,
      run: { ...data.run, runId: "<img src=x onerror=alert(1)>" },
      checkpoints: [checkpoint({ gitTag: "<b>tag</b>", stepName: "<script>1</script>", sonarStatus: "\"><svg onload=1>" })],
      bugs: [bug({ queryText: "<script>alert(1)</script>", failureReason: "<iframe>" })],
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<iframe>");
    expect(html).not.toContain("<svg onload");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("formatCst and embedPngDataUri", () => {
  it("formats instants in El Salvador time with a CST suffix", () => {
    expect(formatCst("2026-01-01T03:30:00.000Z")).toBe("Dec 31, 09:30 PM CST");
    expect(formatCst("not a date")).toBe("not a date");
  });

  it("embeds an existing PNG as a base64 data URI and returns null otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "shift-png-"));
    try {
      const file = join(dir, "a.png");
      writeFileSync(file, Buffer.from([1, 2, 3]));
      expect(embedPngDataUri(file)).toBe(`data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`);
      expect(embedPngDataUri(join(dir, "missing.png"))).toBeNull();
      expect(embedPngDataUri("")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("visual before / after", () => {
  const pass = visual();
  const fail = visual({ id: 2, phase: "after", stepName: "step-3", verdict: "FAIL", targetVisible: false, occluded: true, reason: "chest muscles hide the heart" });

  it("pairs the before and latest after check per query, with standalone after checks", () => {
    const standalone = visual({ id: 3, queryId: "r1-1", phase: "after", queryText: "show the left femur" });
    const later = visual({ id: 4, phase: "after", stepName: "step-3b" });
    const pairs = pairVisualChecks([pass, fail, standalone, later]);
    expect(pairs.map((pair) => pair.queryId)).toEqual(["heart-en", "r1-1"]);
    expect(pairs[0]?.before?.id).toBe(1);
    expect(pairs[0]?.after?.id).toBe(4);
    expect(pairs[1]?.before).toBeUndefined();
  });

  it("shows honest badges, tags and the exact reason; never a green badge on a FAIL", () => {
    const html = renderHtml({ ...data, visualChecks: [pass, fail] });
    expect(html).toContain("VISUAL PASS");
    expect(html).toContain("VISUAL FAIL");
    expect(html).toContain("chest muscles hide the heart");
    expect(html).toContain("Occluded");
    expect(html).toContain("Hidden");
    expect(html).toContain("No screenshot captured");
    expect(html.split("VISUAL PASS")).toHaveLength(2);
    const failCard = html.slice(html.indexOf("step-3"));
    expect(failCard.slice(0, failCard.indexOf("</div>"))).not.toContain("badge-good");
  });

  it("treats a PASS contradicted by an occluded finding as a FAIL", () => {
    const html = renderHtml({ ...data, visualChecks: [visual({ occluded: true })] });
    expect(html).toContain("VISUAL FAIL");
    expect(html).not.toContain("VISUAL PASS");
  });

  it("embeds the screenshot bytes inside the report", () => {
    const dir = mkdtempSync(join(tmpdir(), "shift-shot-"));
    try {
      const file = join(dir, "heart.png");
      writeFileSync(file, Buffer.from("png-bytes"));
      const html = renderHtml({ ...data, visualChecks: [visual({ screenshotPath: file })] });
      expect(html).toContain(`data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`);
      expect(html).not.toContain(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders KPIs: visual passed/total, account rotations, resumes and CST times", () => {
    const html = renderHtml({ ...data, visualChecks: [pass, fail], accountRotations: 3 });
    expect(html).toContain("Account rotations");
    expect(html).toContain("<div class=\"kpi-value\">3</div>");
    expect(html).toContain("Visual QA");
    expect(html).toContain("0/1");
    expect(html).toContain("Auto-resumes");
    expect(html).toContain("Dec 31, 06:00 PM CST");
    expect(html).toContain("PROMOTED");
    expect(html).toContain("ROLLED BACK");
    expect(renderMarkdown({ ...data, accountRotations: 3 })).toContain("Claude account rotations: 3");
  });
});

describe("writeMorningReport", () => {
  it("writes both files from the store", () => {
    const dir = mkdtempSync(join(tmpdir(), "shift-report-"));
    const store = new ShiftStore({ dbPath: join(dir, "s.sqlite") });
    try {
      store.getOrCreateRun("run-1", {});
      store.recordEvent("run-1", "resume", "x");
      store.recordBug({ runId: "run-1", roundNum: 1, category: "c", queryText: "q", failureReason: "r", unmatched: [], returnedNames: [] });
      const written = writeMorningReport(store, "run-1", dir);
      expect(written).toBeDefined();
      expect(readFileSync(join(dir, "morning-report.md"), "utf8")).toContain("Crash / resume count: 1");
      expect(readFileSync(join(dir, "morning-report.html"), "utf8")).toContain("<!doctype html>");
      expect(writeMorningReport(store, "missing", dir)).toBeUndefined();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
