import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BugRecord, CheckpointRecord, RunRecord, ShiftStore } from "./store.js";

export interface ReportData {
  readonly run: Pick<RunRecord, "runId" | "startedAt" | "updatedAt" | "status">;
  readonly checkpoints: readonly CheckpointRecord[];
  readonly bugs: readonly BugRecord[];
  /** Times the run was resumed after a crash / stop. */
  readonly resumeCount: number;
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

function bugCells(bug: BugRecord): string[] {
  return [String(bug.roundNum), bug.category, bug.queryText, bug.failureReason, bug.status, bug.fixCommit?.slice(0, 10) ?? ""];
}

export function renderMarkdown(data: ReportData): string {
  const summary = summarize(data);
  const lines: string[] = [
    `# Overnight shift report — ${escapeMarkdownCell(data.run.runId)}`,
    "",
    "## Run summary",
    "",
    `- Run id: \`${escapeMarkdownCell(data.run.runId)}\``,
    `- Status: ${escapeMarkdownCell(data.run.status)}`,
    `- Started: ${data.run.startedAt}`,
    `- Last update: ${data.run.updatedAt}`,
    `- Duration: ${summary.durationMinutes} min`,
    `- Promoted checkpoints: ${summary.promoted} · rolled back: ${summary.rolledBack}`,
    `- Bugs discovered: ${summary.bugsFound} · fixed: ${summary.bugsFixed}`,
    `- Crash / resume count: ${data.resumeCount}`,
    "",
    "## Fixed Ruler progression",
    "",
    `| ${CHECKPOINT_HEADERS.join(" | ")} |`,
    `| ${CHECKPOINT_HEADERS.map(() => "---").join(" | ")} |`,
  ];
  for (const checkpoint of data.checkpoints) {
    const cells = checkpointCells(checkpoint).map(escapeMarkdownCell);
    const command = checkoutCommand(checkpoint.gitTag);
    cells[1] = command === "" ? "" : `\`${command}\``;
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("", "## Discovered bugs", "");
  if (data.bugs.length === 0) {
    lines.push("No bugs discovered yet.");
  } else {
    lines.push(`| ${BUG_HEADERS.join(" | ")} |`, `| ${BUG_HEADERS.map(() => "---").join(" | ")} |`);
    for (const bug of data.bugs) lines.push(`| ${bugCells(bug).map(escapeMarkdownCell).join(" | ")} |`);
  }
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

function htmlTable(headers: readonly string[], rows: readonly (readonly string[])[], codeColumn?: number): string {
  const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const body = rows
    .map((row) => {
      const cells = row.map((cell, index) => (index === codeColumn && cell !== "" ? `<td><code>${escapeHtml(cell)}</code></td>` : `<td>${escapeHtml(cell)}</td>`));
      return `<tr>${cells.join("")}</tr>`;
    })
    .join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

const STYLE = `
:root { color-scheme: dark; }
body { font: 14px/1.5 -apple-system, "SF Pro Text", Segoe UI, sans-serif; background: #0e1116; color: #d7dde5; margin: 0; padding: 32px; }
h1, h2 { color: #f0f4f8; }
h1 { font-size: 22px; } h2 { font-size: 16px; margin-top: 32px; border-bottom: 1px solid #263040; padding-bottom: 6px; }
table { border-collapse: collapse; width: 100%; margin-top: 12px; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #1c2531; vertical-align: top; }
th { color: #8fa3b8; font-weight: 600; }
code, pre { background: #161c26; border-radius: 4px; padding: 2px 6px; font-family: ui-monospace, Menlo, monospace; }
pre { padding: 12px; overflow-x: auto; }
ul { padding-left: 20px; }
`;

export function renderHtml(data: ReportData): string {
  const summary = summarize(data);
  const rows = data.checkpoints.map((checkpoint) => {
    const cells = checkpointCells(checkpoint);
    cells[1] = checkoutCommand(checkpoint.gitTag);
    return cells;
  });
  const summaryItems: readonly (readonly [string, string])[] = [
    ["Run id", data.run.runId],
    ["Status", data.run.status],
    ["Started", data.run.startedAt],
    ["Last update", data.run.updatedAt],
    ["Duration", `${summary.durationMinutes} min`],
    ["Promoted / rolled back", `${summary.promoted} / ${summary.rolledBack}`],
    ["Bugs discovered / fixed", `${summary.bugsFound} / ${summary.bugsFixed}`],
    ["Crash / resume count", String(data.resumeCount)],
  ];
  const summaryHtml = summaryItems.map(([label, value]) => `<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</li>`).join("\n");
  const bugs = data.bugs.length === 0 ? "<p>No bugs discovered yet.</p>" : htmlTable(BUG_HEADERS, data.bugs.map(bugCells));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`Shift report — ${data.run.runId}`)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Overnight shift report — ${escapeHtml(data.run.runId)}</h1>
<h2>Run summary</h2>
<ul>
${summaryHtml}
</ul>
<h2>Fixed Ruler progression</h2>
${htmlTable(CHECKPOINT_HEADERS, rows, 1)}
<h2>Discovered bugs</h2>
${bugs}
<h2>Inspect a checkpoint</h2>
<pre>git tag --list 'shift-*'
git checkout &lt;tag&gt;
npm run dev
git checkout main</pre>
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
