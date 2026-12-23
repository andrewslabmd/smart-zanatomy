import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutCommand, escapeHtml, escapeMarkdownCell, renderHtml, renderMarkdown, summarize, writeMorningReport, type ReportData } from "./report.js";
import { ShiftStore, type BugRecord, type CheckpointRecord } from "./store.js";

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
