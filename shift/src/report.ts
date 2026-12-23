import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BugRecord, CheckpointRecord, RunRecord, ShiftStore, VisualCheckRecord } from "./store.js";

export interface ReportData {
  readonly run: Pick<RunRecord, "runId" | "startedAt" | "updatedAt" | "status">;
  readonly checkpoints: readonly CheckpointRecord[];
  readonly bugs: readonly BugRecord[];
  /** Times the run was resumed after a crash / stop. */
  readonly resumeCount: number;
  readonly visualChecks: readonly VisualCheckRecord[];
  /** Times a rate limit switched the active Claude account. */
  readonly accountRotations: number;
}

export interface ReportSummary {
  readonly durationMinutes: number;
  readonly promoted: number;
  readonly rolledBack: number;
  readonly bugsFound: number;
  readonly bugsFixed: number;
}

/** Escapes text for safe HTML element and attribute content. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Escapes a Markdown table cell: pipes, newlines, and backticks that would break the table. */
export function escapeMarkdownCell(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replaceAll("`", "'").replace(/\r?\n/g, " ");
}

/** A tag is only ever interpolated into a command when it is a plain git ref name. */
export function checkoutCommand(tag: string | null): string {
  if (tag === null || tag === "") return "";
  return /^[A-Za-z0-9._/-]+$/.test(tag) ? `git checkout ${tag}` : "";
}

const CST_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/El_Salvador",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

/** `2026-01-01T00:00:00Z` -> `Dec 31, 06:00 PM CST` (El Salvador has no daylight saving). Unparseable input is returned as is. */
export function formatCst(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  return `${CST_FORMAT.format(new Date(time)).replaceAll("\u202f", " ")} CST`;
}

/** The PNG as a `data:` URI so the report is one self-contained file; null when the file is missing or unreadable. */
export function embedPngDataUri(filePath: string): string | null {
  try {
    if (filePath === "" || !existsSync(filePath)) return null;
    return `data:image/png;base64,${readFileSync(filePath).toString("base64")}`;
  } catch {
    return null;
  }
}

export function summarize(data: ReportData): ReportSummary {
  const started = Date.parse(data.run.startedAt);
  const updated = Date.parse(data.run.updatedAt);
  const minutes = Number.isNaN(started) || Number.isNaN(updated) ? 0 : Math.max(0, (updated - started) / 60_000);
  return {
    durationMinutes: Math.round(minutes * 10) / 10,
    promoted: data.checkpoints.filter((checkpoint) => checkpoint.promoted).length,
    rolledBack: data.checkpoints.filter((checkpoint) => !checkpoint.promoted).length,
    bugsFound: data.bugs.length,
    bugsFixed: data.bugs.filter((bug) => bug.status === "fixed").length,
  };
}

/** A visual check is a pass only when the judge said PASS and every individual finding agrees. */
export function isVisualCheckPass(check: VisualCheckRecord): boolean {
  return check.verdict === "PASS" && check.targetVisible && !check.occluded && check.anatomyCorrect;
}

export interface VisualPair {
  readonly queryId: string;
  readonly before: VisualCheckRecord | undefined;
  readonly after: VisualCheckRecord | undefined;
}

/**
 * Pairs each query's latest "before" check with its latest "after" check. Queries that only have an "after"
 * check (the per-round edge cases) stand alone. Order: first appearance.
 */
export function pairVisualChecks(checks: readonly VisualCheckRecord[]): VisualPair[] {
  const order: string[] = [];
  const before = new Map<string, VisualCheckRecord>();
  const after = new Map<string, VisualCheckRecord>();
  for (const check of [...checks].sort((a, b) => a.id - b.id)) {
    if (!before.has(check.queryId) && !after.has(check.queryId)) order.push(check.queryId);
    (check.phase === "before" ? before : after).set(check.queryId, check);
  }
  return order.map((queryId) => ({ queryId, before: before.get(queryId), after: after.get(queryId) }));
}

/** Passed / total over the final state of every paired query (the "after" check when there is one). */
export function summarizeVisual(data: ReportData): { readonly passed: number; readonly total: number } {
  const finals = pairVisualChecks(data.visualChecks).map((pair) => pair.after ?? pair.before);
  const checks = finals.filter((check): check is VisualCheckRecord => check !== undefined);
  return { passed: checks.filter(isVisualCheckPass).length, total: checks.length };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

function checkpointCells(checkpoint: CheckpointRecord): string[] {
  return [
    checkpoint.stepName,
    checkpoint.gitTag ?? "",
    `${checkpoint.rulerPassed}/${checkpoint.rulerTotal} (${pct(checkpoint.rulerPassRate)})`,
    checkpoint.rulerAvgF1.toFixed(3),
    String(checkpoint.unmatchedCount),
    `${checkpoint.edgeCasesPassed}/${checkpoint.edgeCasesTotal}`,
    checkpoint.sonarStatus === "" ? "-" : `${checkpoint.sonarStatus} (${checkpoint.sonarIssues})`,
    String(checkpoint.secretsCount),
    checkpoint.promoted ? "yes" : "rolled back",
  ];
}

const CHECKPOINT_HEADERS = ["step", "git tag", "ruler passed", "avg F1", "unmatched", "edge cases", "sonar", "secrets", "promoted"] as const;
const BUG_HEADERS = ["round", "category", "query", "reason", "status", "fix commit"] as const;
const VISUAL_HEADERS = ["query", "phase", "verdict", "visible", "occluded", "anatomy", "reason"] as const;

function bugCells(bug: BugRecord): string[] {
  return [String(bug.roundNum), bug.category, bug.queryText, bug.failureReason, bug.status, bug.fixCommit?.slice(0, 10) ?? ""];
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

function visualCells(check: VisualCheckRecord): string[] {
  return [
    check.queryText,
    check.phase,
    isVisualCheckPass(check) ? "VISUAL PASS" : "VISUAL FAIL",
    yesNo(check.targetVisible),
    yesNo(check.occluded),
    yesNo(check.anatomyCorrect),
    check.reason,
  ];
}

/** `rawColumn` holds pre-validated text (a checkout command) that is emitted without escaping. */
function markdownTable(headers: readonly string[], rows: readonly (readonly string[])[], rawColumn = -1): string[] {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map((cell, index) => (index === rawColumn ? cell : escapeMarkdownCell(cell))).join(" | ")} |`),
  ];
}

export function renderMarkdown(data: ReportData): string {
  const summary = summarize(data);
  const visual = summarizeVisual(data);
  const lines: string[] = [
    `# Overnight shift report — ${escapeMarkdownCell(data.run.runId)}`,
    "",
    "## Run summary",
    "",
    `- Run id: \`${escapeMarkdownCell(data.run.runId)}\``,
    `- Status: ${escapeMarkdownCell(data.run.status)}`,
    `- Started: ${formatCst(data.run.startedAt)} (${data.run.startedAt})`,
    `- Last update: ${formatCst(data.run.updatedAt)} (${data.run.updatedAt})`,
    `- Duration: ${summary.durationMinutes} min`,
    `- Promoted checkpoints: ${summary.promoted} · rolled back: ${summary.rolledBack}`,
    `- Bugs discovered: ${summary.bugsFound} · fixed: ${summary.bugsFixed}`,
    `- Visual 3D QA: ${visual.passed}/${visual.total} passed`,
    `- Claude account rotations: ${data.accountRotations}`,
    `- Crash / resume count: ${data.resumeCount}`,
    "",
    "## Visual 3D QA",
    "",
  ];
  if (data.visualChecks.length === 0) lines.push("No visual checks recorded.");
  else lines.push(...markdownTable(VISUAL_HEADERS, data.visualChecks.map(visualCells)));

  const checkpointRows = data.checkpoints.map((checkpoint) => {
    const cells = checkpointCells(checkpoint);
    const command = checkoutCommand(checkpoint.gitTag);
    cells[1] = command === "" ? "" : `\`${command}\``;
    return cells;
  });
  lines.push("", "## Fixed Ruler progression", "", ...markdownTable(CHECKPOINT_HEADERS, checkpointRows, 1), "", "## Discovered bugs", "");
  if (data.bugs.length === 0) lines.push("No bugs discovered yet.");
  else lines.push(...markdownTable(BUG_HEADERS, data.bugs.map(bugCells)));
  lines.push(
    "",
    "## Inspect a checkpoint",
    "",
    "```sh",
    "git tag --list 'shift-*'          # every checkpoint tag",
    "git checkout <tag>                # inspect the code at that checkpoint",
    "npm run dev                       # re-test the composer at that tag",
    "git checkout main                 # return",
    "```",
    "",
  );
  return lines.join("\n");
}

// ---- HTML -------------------------------------------------------------------------------------------------

type Tone = "good" | "bad" | "neutral";

function badge(label: string, tone: Tone): string {
  return `<span class="badge badge-${tone}">${escapeHtml(label)}</span>`;
}

function chip(label: string, tone: Tone): string {
  return `<span class="tag tag-${tone}">${escapeHtml(label)}</span>`;
}

/** Renders a table whose cells are already-escaped HTML. */
function htmlTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

function sonarBadge(status: string, issues: number): string {
  if (status === "") return "-";
  if (status === "OK") return badge(`OK (${issues})`, "good");
  if (status === "skipped") return badge("SKIPPED", "neutral");
  return badge(`${status.toUpperCase()} (${issues})`, "bad");
}

function checkpointHtmlCells(checkpoint: CheckpointRecord): string[] {
  const command = checkoutCommand(checkpoint.gitTag);
  return [
    escapeHtml(checkpoint.stepName),
    command === "" ? "" : `<code>${escapeHtml(command)}</code>`,
    escapeHtml(`${checkpoint.rulerPassed}/${checkpoint.rulerTotal} (${pct(checkpoint.rulerPassRate)})`),
    escapeHtml(checkpoint.rulerAvgF1.toFixed(3)),
    escapeHtml(String(checkpoint.unmatchedCount)),
    escapeHtml(`${checkpoint.edgeCasesPassed}/${checkpoint.edgeCasesTotal}`),
    sonarBadge(checkpoint.sonarStatus, checkpoint.sonarIssues),
    escapeHtml(String(checkpoint.secretsCount)),
    checkpoint.promoted ? badge("PROMOTED", "good") : badge("ROLLED BACK", "bad"),
  ];
}

const BUG_TONES: Readonly<Record<string, Tone>> = { fixed: "good", open: "bad" };

function bugHtmlCells(bug: BugRecord): string[] {
  return [
    escapeHtml(String(bug.roundNum)),
    escapeHtml(bug.category),
    escapeHtml(bug.queryText),
    escapeHtml(bug.failureReason),
    badge(bug.status.replaceAll("_", " ").toUpperCase(), BUG_TONES[bug.status] ?? "neutral"),
    bug.fixCommit === null ? "" : `<code>${escapeHtml(bug.fixCommit.slice(0, 10))}</code>`,
  ];
}

function findingTags(check: VisualCheckRecord): string {
  return [
    check.targetVisible ? chip("Visible", "good") : chip("Hidden", "bad"),
    check.occluded ? chip("Occluded", "bad") : chip("Clear", "good"),
    check.anatomyCorrect ? chip("Correct", "good") : chip("Wrong", "bad"),
  ].join("");
}

function screenshotHtml(check: VisualCheckRecord, label: string): string {
  const dataUri = embedPngDataUri(check.screenshotPath);
  if (dataUri === null) return `<div class="placeholder">No screenshot captured</div>`;
  return `<img src="${dataUri}" alt="${escapeHtml(`${label}: ${check.queryText}`)}">`;
}

function visualCard(label: string, check: VisualCheckRecord | undefined): string {
  if (check === undefined) {
    return `<div class="shot"><div class="shot-label">${escapeHtml(label)}</div><div class="placeholder">No check recorded</div></div>`;
  }
  const verdictBadge = isVisualCheckPass(check) ? badge("VISUAL PASS", "good") : badge("VISUAL FAIL", "bad");
  const pill = check.pillText === "" ? "" : `<div class="pill-text">Selection: <code>${escapeHtml(check.pillText)}</code></div>`;
  return `<div class="shot">
<div class="shot-head"><span class="shot-label">${escapeHtml(label)} · ${escapeHtml(check.stepName)}</span>${verdictBadge}</div>
${screenshotHtml(check, label)}
<div class="tags">${findingTags(check)}</div>
${pill}
<p class="reason">${escapeHtml(check.reason)}</p>
</div>`;
}

function visualSection(data: ReportData): string {
  const pairs = pairVisualChecks(data.visualChecks);
  if (pairs.length === 0) return `<p class="muted">No visual checks recorded.</p>`;
  return pairs
    .map((pair) => {
      const query = (pair.after ?? pair.before)?.queryText ?? pair.queryId;
      return `<article class="pair">
<h3>${escapeHtml(query)} <span class="muted">${escapeHtml(pair.queryId)}</span></h3>
<div class="pair-grid">
${visualCard("Before", pair.before)}
${visualCard("After", pair.after)}
</div>
</article>`;
    })
    .join("\n");
}

const STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { font: 14px/1.55 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif; background: #0b0e13; color: #d5dbe3; margin: 0; padding: 40px 24px; }
main { max-width: 1180px; margin: 0 auto; }
h1 { font-size: 24px; font-weight: 650; color: #f2f5f9; margin: 0 0 4px; letter-spacing: -0.01em; }
h2 { font-size: 15px; font-weight: 650; color: #f2f5f9; margin: 40px 0 14px; padding-bottom: 8px; border-bottom: 1px solid #1f2733; text-transform: uppercase; letter-spacing: 0.06em; }
h3 { font-size: 14px; font-weight: 600; color: #e6ebf1; margin: 0 0 10px; }
.sub { color: #7f8ea1; margin: 0 0 28px; }
.muted { color: #7f8ea1; font-weight: 400; font-size: 12px; margin-left: 6px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.kpi { background: #11161d; border: 1px solid #1f2733; border-radius: 10px; padding: 14px 16px; }
.kpi-label { color: #7f8ea1; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; }
.kpi-value { color: #f2f5f9; font-size: 20px; font-weight: 650; margin-top: 4px; }
.kpi-sub { color: #7f8ea1; font-size: 12px; margin-top: 2px; }
table { border-collapse: collapse; width: 100%; background: #11161d; border: 1px solid #1f2733; border-radius: 10px; overflow: hidden; }
th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid #1a212b; vertical-align: top; }
th { color: #7f8ea1; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; background: #0e1319; }
tr:last-child td { border-bottom: none; }
code, pre { background: #171e28; border-radius: 4px; padding: 2px 6px; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px; }
pre { padding: 14px; overflow-x: auto; border: 1px solid #1f2733; }
.badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 650; letter-spacing: 0.04em; border: 1px solid transparent; white-space: nowrap; }
.badge-good { background: #12301f; color: #5fd08a; border-color: #1f5a37; }
.badge-bad { background: #3a1719; color: #ff7d7d; border-color: #6b2529; }
.badge-neutral { background: #1b222c; color: #9aa9bb; border-color: #2a3442; }
.tag { display: inline-block; padding: 1px 8px; border-radius: 6px; font-size: 11px; margin: 0 6px 4px 0; }
.tag-good { background: #12301f; color: #5fd08a; }
.tag-bad { background: #3a1719; color: #ff7d7d; }
.tag-neutral { background: #1b222c; color: #9aa9bb; }
.pair { background: #0e1319; border: 1px solid #1f2733; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
.pair-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.shot { background: #11161d; border: 1px solid #1f2733; border-radius: 10px; padding: 12px; min-width: 0; }
.shot-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; }
.shot-label { color: #9aa9bb; font-size: 12px; font-weight: 600; }
.shot img { display: block; width: 100%; height: auto; border-radius: 8px; border: 1px solid #1f2733; background: #000; }
.placeholder { display: flex; align-items: center; justify-content: center; min-height: 160px; border: 1px dashed #2a3442; border-radius: 8px; color: #7f8ea1; }
.tags { margin-top: 10px; }
.pill-text { color: #9aa9bb; font-size: 12px; }
.reason { margin: 8px 0 0; color: #c3ccd7; font-size: 13px; }
@media (max-width: 800px) { .pair-grid { grid-template-columns: 1fr; } }
`;

function kpi(label: string, value: string, sub = ""): string {
  const subHtml = sub === "" ? "" : `<div class="kpi-sub">${escapeHtml(sub)}</div>`;
  return `<div class="kpi"><div class="kpi-label">${escapeHtml(label)}</div><div class="kpi-value">${escapeHtml(value)}</div>${subHtml}</div>`;
}

function isBetter(candidate: CheckpointRecord, top: CheckpointRecord | undefined): boolean {
  if (top === undefined) return true;
  return candidate.rulerPassed > top.rulerPassed || (candidate.rulerPassed === top.rulerPassed && candidate.rulerAvgF1 > top.rulerAvgF1);
}

/** `baseline → best promoted` Fixed Ruler score. */
function rulerProgress(data: ReportData): string {
  const first = data.checkpoints[0];
  if (first === undefined) return "-";
  let best: CheckpointRecord | undefined;
  for (const checkpoint of data.checkpoints) {
    if (checkpoint.promoted && isBetter(checkpoint, best)) best = checkpoint;
  }
  const after = best ?? first;
  return `${first.rulerPassed}/${first.rulerTotal} → ${after.rulerPassed}/${after.rulerTotal}`;
}

export function renderHtml(data: ReportData): string {
  const summary = summarize(data);
  const visual = summarizeVisual(data);
  const kpis = [
    kpi("Status", data.run.status.toUpperCase()),
    kpi("Duration", `${summary.durationMinutes} min`, `${formatCst(data.run.startedAt)} → ${formatCst(data.run.updatedAt)}`),
    kpi("Fixed Ruler", rulerProgress(data), "before → after"),
    kpi("Visual QA", `${visual.passed}/${visual.total}`, "passed"),
    kpi("Bugs", `${summary.bugsFixed}/${summary.bugsFound}`, "fixed / found"),
    kpi("Account rotations", String(data.accountRotations)),
    kpi("Auto-resumes", String(data.resumeCount)),
  ].join("\n");
  const bugs = data.bugs.length === 0 ? `<p class="muted">No bugs discovered yet.</p>` : htmlTable(BUG_HEADERS, data.bugs.map(bugHtmlCells));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`Shift report — ${data.run.runId}`)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Overnight shift report</h1>
<p class="sub">Run <code>${escapeHtml(data.run.runId)}</code></p>
<section class="kpis">
${kpis}
</section>
<h2>Visual before / after</h2>
${visualSection(data)}
<h2>Fixed Ruler progression</h2>
${htmlTable(CHECKPOINT_HEADERS, data.checkpoints.map(checkpointHtmlCells))}
<h2>Discovered bugs</h2>
${bugs}
<h2>Inspect a checkpoint</h2>
<pre>git tag --list 'shift-*'
git checkout &lt;tag&gt;
npm run dev
git checkout main</pre>
</main>
</body>
</html>
`;
}

export function collectReportData(store: ShiftStore, runId: string): ReportData | undefined {
  const run = store.getRun(runId);
  if (run === undefined) return undefined;
  return {
    run,
    checkpoints: store.listCheckpoints(runId),
    bugs: store.listBugs(runId),
    resumeCount: store.countEvents(runId, "resume"),
    visualChecks: store.listVisualChecks(runId),
    accountRotations: store.countEvents(runId, "account_rotation"),
  };
}

/** Writes `morning-report.md` and `morning-report.html` into `runsDir`. Returns the written paths. */
export function writeMorningReport(store: ShiftStore, runId: string, runsDir: string): { readonly markdown: string; readonly html: string } | undefined {
  const data = collectReportData(store, runId);
  if (data === undefined) return undefined;
  mkdirSync(runsDir, { recursive: true });
  const markdown = join(runsDir, "morning-report.md");
  const html = join(runsDir, "morning-report.html");
  writeFileSync(markdown, renderMarkdown(data), "utf8");
  writeFileSync(html, renderHtml(data), "utf8");
  return { markdown, html };
}
