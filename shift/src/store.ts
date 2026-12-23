import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { FileMemoryStore } from "@future-agi/omega-memory";

export type JobStatus = "running" | "completed" | "failed" | "interrupted";
export type RunStatus = "running" | "completed" | "aborted" | "failed";
export type BugStatus = "open" | "fixed" | "rolled_back" | "wontfix";

export interface JobRecord {
  readonly id: number;
  readonly runId: string;
  readonly jobKey: string;
  readonly stepName: string;
  readonly status: JobStatus;
  readonly attempt: number;
  readonly resultJson: string | null;
  readonly errorText: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

export interface RunRecord {
  readonly runId: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly status: RunStatus;
  readonly configJson: string;
}

export interface CheckpointInput {
  readonly runId: string;
  readonly stepName: string;
  readonly gitSha: string | null;
  readonly gitTag: string | null;
  readonly rulerPassRate: number;
  readonly rulerPassed: number;
  readonly rulerTotal: number;
  readonly rulerAvgF1: number;
  readonly unmatchedCount: number;
  readonly edgeCasesPassed: number;
  readonly edgeCasesTotal: number;
  readonly sonarStatus: string;
  readonly sonarIssues: number;
  readonly secretsCount: number;
  readonly promoted: boolean;
  readonly summary: string;
}

export interface CheckpointRecord extends CheckpointInput {
  readonly id: number;
  readonly createdAt: string;
}

export interface BugInput {
  readonly runId: string;
  readonly roundNum: number;
  readonly category: string;
  readonly queryText: string;
  readonly failureReason: string;
  readonly unmatched: readonly string[];
  readonly returnedNames: readonly string[];
}

export interface BugRecord {
  readonly id: number;
  readonly runId: string;
  readonly roundNum: number;
  readonly category: string;
  readonly queryText: string;
  readonly failureReason: string;
  readonly unmatched: readonly string[];
  readonly returnedNames: readonly string[];
  readonly status: BugStatus;
  readonly fixCommit: string | null;
  readonly createdAt: string;
}

export type VisualPhaseName = "before" | "after";

export interface VisualCheckInput {
  readonly runId: string;
  readonly stepName: string;
  readonly queryId: string;
  readonly queryText: string;
  readonly phase: VisualPhaseName;
  readonly screenshotPath: string;
  readonly pillText: string;
  readonly commandsSummary: string;
  readonly verdict: "PASS" | "FAIL";
  readonly targetVisible: boolean;
  readonly occluded: boolean;
  readonly anatomyCorrect: boolean;
  readonly reason: string;
}

export interface VisualCheckRecord extends VisualCheckInput {
  readonly id: number;
  readonly createdAt: string;
}

export interface ShiftStoreOptions {
  /** SQLite file. Default `<runsDir>/shift-state.sqlite`. `:memory:` keeps everything in memory. */
  readonly dbPath?: string;
  /** Directory for the default sqlite / Omega files. Default `<cwd>/runs`. */
  readonly runsDir?: string;
  /** Omega durable journal file. Default `<runsDir>/omega-journal.json` (disabled for `:memory:` unless set). */
  readonly journalPath?: string;
  /** Omega memory file. Default `<runsDir>/omega-memory.json` (disabled for `:memory:` unless set). */
  readonly memoryPath?: string;
}

export interface JournalEntry {
  readonly runId: string;
  readonly jobKey: string;
  readonly attempt: number;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: Record<string, string | number | boolean | null>;
  readonly error?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shift_runs (
  run_id TEXT PRIMARY KEY, started_at TEXT, updated_at TEXT, status TEXT, config_json TEXT
);
CREATE TABLE IF NOT EXISTS shift_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, job_key TEXT, step_name TEXT, status TEXT,
  attempt INTEGER, result_json TEXT, error_text TEXT, started_at TEXT, ended_at TEXT,
  UNIQUE(run_id, job_key)
);
CREATE TABLE IF NOT EXISTS shift_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, step_name TEXT, git_sha TEXT, git_tag TEXT,
  ruler_pass_rate REAL, ruler_passed INTEGER, ruler_total INTEGER, ruler_avg_f1 REAL,
  unmatched_count INTEGER, edge_cases_passed INTEGER, edge_cases_total INTEGER, sonar_status TEXT,
  sonar_issues INTEGER, secrets_count INTEGER, promoted INTEGER, summary TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS shift_bugs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, round_num INTEGER, category TEXT, query_text TEXT,
  failure_reason TEXT, unmatched_json TEXT, returned_names_json TEXT, status TEXT, fix_commit TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS shift_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, kind TEXT, detail TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS visual_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  query_id TEXT NOT NULL,
  query_text TEXT NOT NULL,
  phase TEXT NOT NULL,
  screenshot_path TEXT NOT NULL,
  pill_text TEXT NOT NULL,
  commands_summary TEXT NOT NULL,
  verdict TEXT NOT NULL,
  target_visible INTEGER NOT NULL,
  occluded INTEGER NOT NULL,
  anatomy_correct INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

const OMEGA_WORKSPACE_ID = "smart-zanatomy";

type Row = Record<string, SQLOutputValue>;

function text(row: Row, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function textOrNull(row: Row, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function num(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return 0;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    // Corrupt JSON in an old row must never break reporting.
    return [];
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function toJob(row: Row): JobRecord {
  return {
    id: num(row, "id"),
    runId: text(row, "run_id"),
    jobKey: text(row, "job_key"),
    stepName: text(row, "step_name"),
    status: text(row, "status") as JobStatus,
    attempt: num(row, "attempt"),
    resultJson: textOrNull(row, "result_json"),
    errorText: textOrNull(row, "error_text"),
    startedAt: textOrNull(row, "started_at"),
    endedAt: textOrNull(row, "ended_at"),
  };
}

function toCheckpoint(row: Row): CheckpointRecord {
  return {
    id: num(row, "id"),
    runId: text(row, "run_id"),
    stepName: text(row, "step_name"),
    gitSha: textOrNull(row, "git_sha"),
    gitTag: textOrNull(row, "git_tag"),
    rulerPassRate: num(row, "ruler_pass_rate"),
    rulerPassed: num(row, "ruler_passed"),
    rulerTotal: num(row, "ruler_total"),
    rulerAvgF1: num(row, "ruler_avg_f1"),
    unmatchedCount: num(row, "unmatched_count"),
    edgeCasesPassed: num(row, "edge_cases_passed"),
    edgeCasesTotal: num(row, "edge_cases_total"),
    sonarStatus: text(row, "sonar_status"),
    sonarIssues: num(row, "sonar_issues"),
    secretsCount: num(row, "secrets_count"),
    promoted: num(row, "promoted") === 1,
    summary: text(row, "summary"),
    createdAt: text(row, "created_at"),
  };
}

function toBug(row: Row): BugRecord {
  return {
    id: num(row, "id"),
    runId: text(row, "run_id"),
    roundNum: num(row, "round_num"),
    category: text(row, "category"),
    queryText: text(row, "query_text"),
    failureReason: text(row, "failure_reason"),
    unmatched: parseStringArray(text(row, "unmatched_json")),
    returnedNames: parseStringArray(text(row, "returned_names_json")),
    status: text(row, "status") as BugStatus,
    fixCommit: textOrNull(row, "fix_commit"),
    createdAt: text(row, "created_at"),
  };
}

function toVisualCheck(row: Row): VisualCheckRecord {
  return {
    id: num(row, "id"),
    runId: text(row, "run_id"),
    stepName: text(row, "step_name"),
    queryId: text(row, "query_id"),
    queryText: text(row, "query_text"),
    phase: text(row, "phase") === "before" ? "before" : "after",
    screenshotPath: text(row, "screenshot_path"),
    pillText: text(row, "pill_text"),
    commandsSummary: text(row, "commands_summary"),
    verdict: text(row, "verdict") === "PASS" ? "PASS" : "FAIL",
    targetVisible: num(row, "target_visible") === 1,
    occluded: num(row, "occluded") === 1,
    anatomyCorrect: num(row, "anatomy_correct") === 1,
    reason: text(row, "reason"),
    createdAt: text(row, "created_at"),
  };
}

/** Durable superstep store: SQLite is the source of truth, Omega journal + memory are best-effort mirrors. */
export class ShiftStore {
  private readonly db: DatabaseSync;
  private readonly journal: FileOmegaDurableTaskJournalStore | undefined;
  private readonly memory: FileMemoryStore | undefined;
  readonly dbPath: string;

  constructor(options: ShiftStoreOptions = {}) {
    const runsDir = options.runsDir ?? join(process.cwd(), "runs");
    this.dbPath = options.dbPath ?? join(runsDir, "shift-state.sqlite");
    const inMemory = this.dbPath === ":memory:";
    if (!inMemory) mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);

    const baseDir = inMemory ? undefined : dirname(this.dbPath);
    const journalPath = options.journalPath ?? (baseDir === undefined ? undefined : join(baseDir, "omega-journal.json"));
    const memoryPath = options.memoryPath ?? (baseDir === undefined ? undefined : join(baseDir, "omega-memory.json"));
    this.journal = journalPath === undefined ? undefined : new FileOmegaDurableTaskJournalStore(journalPath);
    this.memory = memoryPath === undefined ? undefined : new FileMemoryStore(memoryPath);
  }

  close(): void {
    this.db.close();
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  // ---- runs -------------------------------------------------------------------------------------

  /** Returns the existing run (resume) or creates it. */
  getOrCreateRun(runId: string, config: Record<string, unknown>): RunRecord {
    const existing = this.getRun(runId);
    if (existing !== undefined) return existing;
    const now = nowIso();
    this.run(
      "INSERT INTO shift_runs (run_id, started_at, updated_at, status, config_json) VALUES (?, ?, ?, 'running', ?)",
      runId,
      now,
      now,
      JSON.stringify(config),
    );
    const created = this.getRun(runId);
    if (created === undefined) throw new Error(`Could not create run ${runId}`);
    return created;
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.one("SELECT * FROM shift_runs WHERE run_id = ?", runId);
    if (row === undefined) return undefined;
    return {
      runId: text(row, "run_id"),
      startedAt: text(row, "started_at"),
      updatedAt: text(row, "updated_at"),
      status: text(row, "status") as RunStatus,
      configJson: text(row, "config_json"),
    };
  }

  setRunStatus(runId: string, status: RunStatus): void {
    this.run("UPDATE shift_runs SET status = ?, updated_at = ? WHERE run_id = ?", status, nowIso(), runId);
  }

  latestRunId(): string | undefined {
    const row = this.one("SELECT run_id FROM shift_runs ORDER BY started_at DESC, rowid DESC LIMIT 1");
    return row === undefined ? undefined : text(row, "run_id");
  }

  // ---- jobs (strict idempotency) ------------------------------------------------------------------

  getJob(runId: string, jobKey: string): JobRecord | undefined {
    const row = this.one("SELECT * FROM shift_jobs WHERE run_id = ? AND job_key = ?", runId, jobKey);
    return row === undefined ? undefined : toJob(row);
  }

  isJobCompleted(runId: string, jobKey: string): boolean {
    return this.getJob(runId, jobKey)?.status === "completed";
  }

  /** Marks the job running and increments its attempt counter. Never call for a completed job. */
  startJob(runId: string, jobKey: string, stepName: string): JobRecord {
    const now = nowIso();
    this.run(
      `INSERT INTO shift_jobs (run_id, job_key, step_name, status, attempt, started_at)
       VALUES (?, ?, ?, 'running', 1, ?)
       ON CONFLICT(run_id, job_key) DO UPDATE SET
         status = 'running', attempt = attempt + 1, step_name = excluded.step_name,
         started_at = excluded.started_at, ended_at = NULL, error_text = NULL
       WHERE status != 'completed'`,
      runId,
      jobKey,
      stepName,
      now,
    );
    const job = this.getJob(runId, jobKey);
    if (job === undefined) throw new Error(`Could not start job ${jobKey}`);
    return job;
  }

  completeJob(runId: string, jobKey: string, result: unknown): void {
    this.run(
      "UPDATE shift_jobs SET status = 'completed', result_json = ?, error_text = NULL, ended_at = ? WHERE run_id = ? AND job_key = ?",
      JSON.stringify(result ?? null),
      nowIso(),
      runId,
      jobKey,
    );
  }

  failJob(runId: string, jobKey: string, errorText: string): void {
    this.run(
      "UPDATE shift_jobs SET status = 'failed', error_text = ?, ended_at = ? WHERE run_id = ? AND job_key = ? AND status != 'completed'",
      errorText.slice(0, 8000),
      nowIso(),
      runId,
      jobKey,
    );
  }

  /**
   * On `--resume`: flips leftover `running` rows (a SIGKILL crash) to `interrupted` so they retry cleanly.
   * Completed jobs are never touched. Returns the interrupted job keys.
   */
  markInterruptedRunningJobs(runId: string): string[] {
    const rows = this.all("SELECT job_key FROM shift_jobs WHERE run_id = ? AND status = 'running'", runId);
    const keys = rows.map((row) => text(row, "job_key"));
    if (keys.length > 0) {
      this.run(
        "UPDATE shift_jobs SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'",
        nowIso(),
        runId,
      );
    }
    return keys;
  }

  listJobs(runId: string): JobRecord[] {
    return this.all("SELECT * FROM shift_jobs WHERE run_id = ? ORDER BY id", runId).map(toJob);
  }

  // ---- events -------------------------------------------------------------------------------------

  recordEvent(runId: string, kind: string, detail: string): void {
    this.run("INSERT INTO shift_events (run_id, kind, detail, created_at) VALUES (?, ?, ?, ?)", runId, kind, detail.slice(0, 2000), nowIso());
  }

  countEvents(runId: string, kind: string): number {
    const row = this.one("SELECT COUNT(*) AS n FROM shift_events WHERE run_id = ? AND kind = ?", runId, kind);
    return row === undefined ? 0 : num(row, "n");
  }

  // ---- checkpoints --------------------------------------------------------------------------------

  /** Records a checkpoint; a retried step replaces its earlier row (same run + step name). */
  recordCheckpoint(input: CheckpointInput): number {
    this.run("DELETE FROM shift_checkpoints WHERE run_id = ? AND step_name = ?", input.runId, input.stepName);
    this.run(
      `INSERT INTO shift_checkpoints (run_id, step_name, git_sha, git_tag, ruler_pass_rate, ruler_passed, ruler_total,
         ruler_avg_f1, unmatched_count, edge_cases_passed, edge_cases_total, sonar_status, sonar_issues, secrets_count,
         promoted, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.runId,
      input.stepName,
      input.gitSha,
      input.gitTag,
      input.rulerPassRate,
      input.rulerPassed,
      input.rulerTotal,
      input.rulerAvgF1,
      input.unmatchedCount,
      input.edgeCasesPassed,
      input.edgeCasesTotal,
      input.sonarStatus,
      input.sonarIssues,
      input.secretsCount,
      input.promoted ? 1 : 0,
      input.summary,
      nowIso(),
    );
    const row = this.one("SELECT last_insert_rowid() AS id");
    return row === undefined ? 0 : num(row, "id");
  }

  listCheckpoints(runId: string): CheckpointRecord[] {
    return this.all("SELECT * FROM shift_checkpoints WHERE run_id = ? ORDER BY id", runId).map(toCheckpoint);
  }

  /** The best promoted ruler score so far (highest pass count, then avg F1). */
  bestPromotedCheckpoint(runId: string): CheckpointRecord | undefined {
    const row = this.one(
      "SELECT * FROM shift_checkpoints WHERE run_id = ? AND promoted = 1 ORDER BY ruler_passed DESC, ruler_avg_f1 DESC, id DESC LIMIT 1",
      runId,
    );
    return row === undefined ? undefined : toCheckpoint(row);
  }

  // ---- bugs ---------------------------------------------------------------------------------------

  /** Drops a round's bugs so a retried round does not record duplicates. */
  deleteBugsForRound(runId: string, roundNum: number): void {
    this.run("DELETE FROM shift_bugs WHERE run_id = ? AND round_num = ?", runId, roundNum);
  }

  recordBug(input: BugInput): number {
    this.run(
      `INSERT INTO shift_bugs (run_id, round_num, category, query_text, failure_reason, unmatched_json,
         returned_names_json, status, fix_commit, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?)`,
      input.runId,
      input.roundNum,
      input.category,
      input.queryText,
      input.failureReason,
      JSON.stringify(input.unmatched),
      JSON.stringify(input.returnedNames.slice(0, 200)),
      nowIso(),
    );
    const row = this.one("SELECT last_insert_rowid() AS id");
    return row === undefined ? 0 : num(row, "id");
  }

  listBugs(runId: string): BugRecord[] {
    return this.all("SELECT * FROM shift_bugs WHERE run_id = ? ORDER BY id", runId).map(toBug);
  }

  updateBugStatus(id: number, status: BugStatus, fixCommit?: string): void {
    this.run("UPDATE shift_bugs SET status = ?, fix_commit = COALESCE(?, fix_commit) WHERE id = ?", status, fixCommit ?? null, id);
  }

  // ---- visual checks ------------------------------------------------------------------------------

  recordVisualCheck(input: VisualCheckInput): number {
    this.run(
      `INSERT INTO visual_checks (run_id, step_name, query_id, query_text, phase, screenshot_path, pill_text,
         commands_summary, verdict, target_visible, occluded, anatomy_correct, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.runId,
      input.stepName,
      input.queryId,
      input.queryText,
      input.phase,
      input.screenshotPath,
      input.pillText,
      input.commandsSummary,
      input.verdict,
      input.targetVisible ? 1 : 0,
      input.occluded ? 1 : 0,
      input.anatomyCorrect ? 1 : 0,
      input.reason,
      nowIso(),
    );
    const row = this.one("SELECT last_insert_rowid() AS id");
    return row === undefined ? 0 : num(row, "id");
  }

  listVisualChecks(runId: string): VisualCheckRecord[] {
    return this.all("SELECT * FROM visual_checks WHERE run_id = ? ORDER BY id", runId).map(toVisualCheck);
  }

  // ---- Omega mirrors (best-effort, never throw) -----------------------------------------------------

  async recordOmegaMemory(content: string, tags: readonly string[]): Promise<boolean> {
    if (this.memory === undefined) return false;
    try {
      await this.memory.put({
        scope: "workspace",
        workspaceId: OMEGA_WORKSPACE_ID,
        kind: "episodic",
        content,
        tags: [...tags],
        importance: 0.6,
      });
      return true;
    } catch (error) {
      process.stderr.write(`[shift] omega memory write skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  }

  async recordOmegaJournal(entry: JournalEntry): Promise<boolean> {
    if (this.journal === undefined) return false;
    try {
      await this.journal.save({
        taskId: entry.runId,
        epochId: "shift",
        stepId: entry.jobKey,
        idempotencyKey: `${entry.runId}:${entry.jobKey}:a${entry.attempt}`,
        stepKind: "activity",
        status: entry.status,
        input: { jobKey: entry.jobKey, attempt: entry.attempt },
        ...(entry.result !== undefined ? { result: entry.result } : {}),
        ...(entry.error !== undefined ? { error: entry.error.slice(0, 2000) } : {}),
      });
      return true;
    } catch (error) {
      process.stderr.write(`[shift] omega journal write skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  }
}
