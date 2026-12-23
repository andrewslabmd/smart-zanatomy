import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runProcess, tail, type ProcessResult } from "./exec.js";
import { buildSafeEnv } from "./safety.js";

/** Paths the shift may change; status / add / clean are all limited to these (never `runs/`). */
export const WATCHED_PATHS = ["apps", "shift", "scripts", "data/knowledge", "package.json", "package-lock.json"] as const;
const CLEAN_PATHS = ["apps", "shift", "scripts", "data/knowledge"] as const;
const SCAN_PATHS = ["apps", "shift", "scripts", "data/knowledge"] as const;

export const SONAR_PROJECT_KEY = "andrewslabmd_smart-zanatomy";
const SONAR_BASE_URL = "https://sonarcloud.io/api";

export interface LocalChecksResult {
  readonly ok: boolean;
  readonly failedStep: string | null;
  readonly output: string;
  readonly secretsCount: number;
}

function checkEnv(): Record<string, string> {
  return buildSafeEnv(process.env, { CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" });
}

function describe(step: string, result: ProcessResult): string {
  const body = tail(`${result.stdout}\n${result.stderr}`.trim(), 6000);
  const reason = result.timedOut ? "timed out" : `exit ${result.code}`;
  return `### ${step} (${reason})\n${body}`;
}

const secretsJsonSchema = z.object({
  data: z.object({
    outcome: z.string().optional(),
    complete: z.boolean().optional(),
    findings: z.array(z.unknown()).default([]),
  }),
});

/** Counts findings in `tirion secrets scan --json`; an unparseable failing scan counts as 1 so it can never pass silently. */
export function parseSecretsScan(stdout: string, exitCode: number): number {
  try {
    const parsed = secretsJsonSchema.parse(JSON.parse(stdout));
    if (parsed.data.findings.length > 0) return parsed.data.findings.length;
    return exitCode === 0 ? 0 : 1;
  } catch {
    // Unparseable output: trust only a clean exit code.
    return exitCode === 0 ? 0 : 1;
  }
}

/** Scans the shift-owned paths for secrets; reports counts only, never values. */
export async function runSecretsScan(repoRoot: string): Promise<{ readonly count: number; readonly output: string }> {
  let count = 0;
  const notes: string[] = [];
  for (const path of SCAN_PATHS) {
    if (!existsSync(join(repoRoot, path))) continue;
    const result = await runProcess(
      "tirion",
      ["secrets", "scan", "--json", "--no-progress", "--untracked", "--exclude", "**/node_modules/**", "--exclude", "**/dist/**", path],
      { cwd: repoRoot, env: checkEnv(), timeoutMs: 5 * 60_000 },
    );
    const found = parseSecretsScan(result.stdout, result.code);
    count += found;
    if (found > 0) notes.push(`${path}: ${found} finding(s) (exit ${result.code}); run \`tirion secrets scan ${path}\` for locations`);
  }
  return { count, output: notes.join("\n") };
}

/** typecheck + test + build + secrets scan, stopping at the first failing step. */
export async function runLocalChecks(repoRoot: string): Promise<LocalChecksResult> {
  const steps: ReadonlyArray<{ readonly name: string; readonly args: readonly string[] }> = [
    { name: "typecheck", args: ["run", "typecheck"] },
    { name: "test", args: ["test"] },
    { name: "build", args: ["run", "build"] },
  ];
  for (const step of steps) {
    const result = await runProcess("npm", step.args, { cwd: repoRoot, env: checkEnv(), timeoutMs: 15 * 60_000 });
    if (result.code !== 0) {
      return { ok: false, failedStep: step.name, output: describe(`npm ${step.args.join(" ")}`, result), secretsCount: 0 };
    }
  }
  const secrets = await runSecretsScan(repoRoot);
  if (secrets.count > 0) {
    return { ok: false, failedStep: "secrets", output: `### tirion secrets scan\n${secrets.output}`, secretsCount: secrets.count };
  }
  return { ok: true, failedStep: null, output: "typecheck, test, build and secrets scan passed", secretsCount: 0 };
}

// ---- git --------------------------------------------------------------------------------------------

async function git(repoRoot: string, args: readonly string[], timeoutMs = 120_000): Promise<ProcessResult> {
  return runProcess("git", args, { cwd: repoRoot, env: buildSafeEnv(process.env, { GIT_TERMINAL_PROMPT: "0" }), timeoutMs });
}

function existing(repoRoot: string, paths: readonly string[]): string[] {
  return paths.filter((path) => existsSync(join(repoRoot, path)));
}

/** True when a shift-owned path has uncommitted or untracked changes. */
export async function gitStatusDirty(repoRoot: string): Promise<boolean> {
  const result = await git(repoRoot, ["status", "--porcelain", "--", ...WATCHED_PATHS]);
  if (result.code !== 0) throw new Error(`git status failed: ${result.stderr.trim()}`);
  return result.stdout.trim() !== "";
}

export async function gitHeadSha(repoRoot: string): Promise<string> {
  const result = await git(repoRoot, ["rev-parse", "HEAD"]);
  if (result.code !== 0) throw new Error(`git rev-parse failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** Restores tracked files to HEAD and removes untracked files in the shift-owned paths. */
export async function gitRollback(repoRoot: string): Promise<void> {
  const reset = await git(repoRoot, ["reset", "--hard", "HEAD"]);
  if (reset.code !== 0) throw new Error(`git reset failed: ${reset.stderr.trim()}`);
  const clean = await git(repoRoot, ["clean", "-fd", "--", ...CLEAN_PATHS]);
  if (clean.code !== 0) throw new Error(`git clean failed: ${clean.stderr.trim()}`);
}

/** Commits the shift-owned paths when they changed (a no-op commit is skipped), then (re)tags HEAD. Returns the HEAD sha. */
export async function gitCommitAndTag(repoRoot: string, message: string, tag: string): Promise<string> {
  const add = await git(repoRoot, ["add", "-A", "--", ...existing(repoRoot, WATCHED_PATHS)]);
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
  const staged = await git(repoRoot, ["diff", "--cached", "--quiet"]);
  if (staged.code === 1) {
    const commit = await git(repoRoot, ["commit", "-m", message]);
    if (commit.code !== 0) throw new Error(`git commit failed: ${tail(`${commit.stdout}\n${commit.stderr}`, 1500)}`);
  } else if (staged.code !== 0) {
    throw new Error(`git diff --cached failed: ${staged.stderr.trim()}`);
  }
  const tagResult = await git(repoRoot, ["tag", "-f", "-a", tag, "-m", message]);
  if (tagResult.code !== 0) throw new Error(`git tag failed: ${tagResult.stderr.trim()}`);
  return gitHeadSha(repoRoot);
}

/** Tags the current HEAD without committing anything (used for the baseline). Returns the HEAD sha. */
export async function gitTagHead(repoRoot: string, tag: string, message: string): Promise<string> {
  const tagResult = await git(repoRoot, ["tag", "-f", "-a", tag, "-m", message]);
  if (tagResult.code !== 0) throw new Error(`git tag failed: ${tagResult.stderr.trim()}`);
  return gitHeadSha(repoRoot);
}

/** Undoes a local, never-pushed promotion: hard-resets to `sha`, cleans shift-owned untracked files and deletes `tag`. */
export async function gitResetTo(repoRoot: string, sha: string, tag: string): Promise<void> {
  const reset = await git(repoRoot, ["reset", "--hard", sha]);
  if (reset.code !== 0) throw new Error(`git reset failed: ${reset.stderr.trim()}`);
  await git(repoRoot, ["tag", "-d", tag]);
  const clean = await git(repoRoot, ["clean", "-fd", "--", ...CLEAN_PATHS]);
  if (clean.code !== 0) throw new Error(`git clean failed: ${clean.stderr.trim()}`);
}

/** Reverts an already-pushed commit with a new commit (history stays linear; nothing is force-pushed). */
export async function gitRevert(repoRoot: string, sha: string): Promise<boolean> {
  const result = await git(repoRoot, ["revert", "--no-edit", sha]);
  if (result.code !== 0) {
    await git(repoRoot, ["revert", "--abort"]);
    return false;
  }
  return true;
}

/** Pushes the current branch and all tags. Returns ok plus the (secret-free) git output. */
export async function gitPushWithTags(repoRoot: string): Promise<{ readonly ok: boolean; readonly output: string }> {
  const branch = await git(repoRoot, ["push", "origin", "HEAD"], 5 * 60_000);
  if (branch.code !== 0) return { ok: false, output: tail(`${branch.stdout}\n${branch.stderr}`.trim(), 1500) };
  const tags = await git(repoRoot, ["push", "--force", "origin", "--tags"], 5 * 60_000);
  return { ok: tags.code === 0, output: tail(`${tags.stdout}\n${tags.stderr}`.trim(), 1500) };
}

// ---- SonarQube Cloud --------------------------------------------------------------------------------

export interface SonarIssueDetail {
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly line: number | null;
  readonly message: string;
}

export interface SonarGateResult {
  readonly ok: boolean;
  readonly status: string;
  readonly issues: number;
  readonly revision: string;
  readonly message: string;
  readonly issueDetails: readonly SonarIssueDetail[];
}

export interface SonarDeps {
  readonly fetchImpl?: typeof fetch;
  /** Returns the API token. Default: macOS Keychain. The token is never logged or returned. */
  readonly tokenProvider?: () => Promise<string>;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
}

/** Reads the SonarQube Cloud token from the macOS Keychain. Error messages never include the token. */
export async function readSonarTokenFromKeychain(): Promise<string> {
  const result = await runProcess("security", ["find-generic-password", "-a", "andrewslabmd", "-s", "sonarcloud-smart-zanatomy", "-w"], {
    timeoutMs: 15_000,
    maxOutputChars: 4096,
  });
  const token = result.stdout.trim();
  if (result.code !== 0 || token === "") throw new Error("SonarQube Cloud token not found in the macOS Keychain");
  return token;
}

const analysesSchema = z.object({ analyses: z.array(z.object({ revision: z.string().optional() })).default([]) });
const gateSchema = z.object({ projectStatus: z.object({ status: z.string() }) });
const issuesSchema = z.object({ total: z.number() });
const issueDetailsSchema = z.object({
  total: z.number(),
  issues: z
    .array(
      z.object({
        rule: z.string(),
        severity: z.string(),
        component: z.string(),
        line: z.number().optional(),
        message: z.string(),
      }),
    )
    .default([]),
});

const MAX_SONAR_ISSUE_DETAILS = 50;

/** Fetches up to 50 open issues with their locations; the project-key prefix is stripped from each component. */
async function fetchIssueDetails(
  fetchImpl: typeof fetch,
  token: string,
  signal: AbortSignal | undefined,
): Promise<readonly SonarIssueDetail[]> {
  const detail = await sonarGet(
    fetchImpl,
    token,
    `issues/search?componentKeys=${SONAR_PROJECT_KEY}&resolved=false&ps=${MAX_SONAR_ISSUE_DETAILS}`,
    issueDetailsSchema,
    signal,
  );
  const prefix = `${SONAR_PROJECT_KEY}:`;
  return detail.issues.slice(0, MAX_SONAR_ISSUE_DETAILS).map((issue) => ({
    rule: issue.rule,
    severity: issue.severity,
    component: issue.component.startsWith(prefix) ? issue.component.slice(prefix.length) : issue.component,
    line: issue.line ?? null,
    message: issue.message,
  }));
}

async function sonarGet<T>(fetchImpl: typeof fetch, token: string, path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetchImpl(`${SONAR_BASE_URL}/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`SonarQube Cloud HTTP ${response.status} for ${path.split("?")[0] ?? path}`);
  return schema.parse(await response.json());
}

/**
 * Waits until SonarQube Cloud has analysed `expectedRevision`, then requires the quality gate to be `OK`
 * and zero unresolved issues.
 */
export async function checkSonarCloudGate(expectedRevision: string, timeoutMs: number, deps: SonarDeps = {}): Promise<SonarGateResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const interval = deps.pollIntervalMs ?? 15_000;
  let token: string;
  try {
    token = await (deps.tokenProvider ?? readSonarTokenFromKeychain)();
  } catch (error) {
    return { ok: false, status: "NO_TOKEN", issues: -1, revision: "", message: error instanceof Error ? error.message : "token unavailable", issueDetails: [] };
  }

  const deadline = Date.now() + timeoutMs;
  let latestRevision = "";
  let lastError = "";
  for (;;) {
    if (deps.signal?.aborted === true) {
      return { ok: false, status: "ABORTED", issues: -1, revision: latestRevision, message: "aborted", issueDetails: [] };
    }
    try {
      const analyses = await sonarGet(fetchImpl, token, `project_analyses/search?project=${SONAR_PROJECT_KEY}&ps=1`, analysesSchema, deps.signal);
      latestRevision = analyses.analyses[0]?.revision ?? "";
      if (latestRevision === expectedRevision) break;
      lastError = `waiting for analysis of ${expectedRevision.slice(0, 8)} (latest: ${latestRevision.slice(0, 8) || "none"})`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() + interval > deadline) {
      return { ok: false, status: "TIMEOUT", issues: -1, revision: latestRevision, message: `timed out: ${lastError}`, issueDetails: [] };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
  }

  try {
    const gate = await sonarGet(fetchImpl, token, `qualitygates/project_status?projectKey=${SONAR_PROJECT_KEY}`, gateSchema, deps.signal);
    const issues = await sonarGet(
      fetchImpl,
      token,
      `issues/search?componentKeys=${SONAR_PROJECT_KEY}&resolved=false&ps=1`,
      issuesSchema,
      deps.signal,
    );
    const status = gate.projectStatus.status;
    const ok = status === "OK" && issues.total === 0;
    const issueDetails = issues.total > 0 ? await fetchIssueDetails(fetchImpl, token, deps.signal) : [];
    return {
      ok,
      status,
      issues: issues.total,
      revision: latestRevision,
      message: ok ? "quality gate OK, 0 open issues" : `quality gate ${status}, ${issues.total} open issue(s)`,
      issueDetails,
    };
  } catch (error) {
    return {
      ok: false,
      status: "ERROR",
      issues: -1,
      revision: latestRevision,
      message: error instanceof Error ? error.message : String(error),
      issueDetails: [],
    };
  }
}
