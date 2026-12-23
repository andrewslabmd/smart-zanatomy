import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadCatalogNames, sampleNames, termsSatisfiable } from "./catalog.js";
import {
  checkSonarCloudGate,
  gitCommitAndTag,
  gitHeadSha,
  gitPushWithTags,
  gitResetTo,
  gitRevert,
  gitRollback,
  gitStatusDirty,
  gitTagHead,
  runLocalChecks,
  type LocalChecksResult,
} from "./gates.js";
import {
  categoryForRound,
  clusterOf,
  fixerPrompt,
  layer1Prompt,
  layer2Prompt,
  layer3Prompt,
  retryPrompt,
  stressGenerationPrompt,
} from "./prompts.js";
import { writeMorningReport } from "./report.js";
import {
  aggregateResults,
  evaluateQueries,
  FIXED_RULER,
  rulerNotWorse,
  type EvalEntry,
  type QueryResult,
  type RulerSummary,
} from "./ruler.js";
import { runClaudePrompt, runTirionBuild } from "./runner.js";
import { sleep } from "./safety.js";
import type { BugRecord, ShiftStore } from "./store.js";

export interface ShiftConfig {
  readonly runId: string;
  readonly repoRoot: string;
  readonly runsDir: string;
  readonly durationMinutes: number;
  readonly maxRounds: number;
  readonly minRoundIntervalSec: number;
  readonly resume: boolean;
  readonly baselineOnly: boolean;
  readonly localOnly: boolean;
  readonly simulateCrashAfterJob?: string | undefined;
}

export type RunOutcome = "completed" | "aborted";

interface Ctx {
  readonly config: ShiftConfig;
  readonly store: ShiftStore;
  readonly signal: AbortSignal;
  readonly log: (message: string) => void;
}

/** Thrown when SIGINT / SIGTERM stopped the shift; the working tree has already been rolled back. */
export class ShiftAbortedError extends Error {
  constructor() {
    super("shift aborted by signal");
    this.name = "ShiftAbortedError";
  }
}

const STEP_TIMEOUT_MS = 45 * 60_000;
const FIXER_TIMEOUT_MS = 30 * 60_000;
const CLAUDE_TIMEOUT_MS = 5 * 60_000;
const SONAR_TIMEOUT_MS = 15 * 60_000;
const MAX_FIX_CLUSTERS = 3;
const F1_EPSILON = 1e-6;

// ---- helpers ------------------------------------------------------------------------------------------

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInfraFailure(result: QueryResult): boolean {
  return !result.passed && result.reason.startsWith("model error");
}

/** Rolls the tree back and throws when the shift was stopped by a signal. */
async function abortIfSignalled(ctx: Ctx): Promise<void> {
  if (!ctx.signal.aborted) return;
  await gitRollback(ctx.config.repoRoot);
  throw new ShiftAbortedError();
}

function refreshReport(ctx: Ctx): void {
  try {
    writeMorningReport(ctx.store, ctx.config.runId, ctx.config.runsDir);
  } catch (error) {
    ctx.log(`morning report skipped: ${errorText(error)}`);
  }
}

type JobOutcome<T> = { readonly skipped: true } | { readonly skipped: false; readonly value: T };

/**
 * Runs `work` exactly once per run: a completed job is skipped forever (also across crashes / --resume).
 * `succeeded(value)` false marks the job failed so a later --resume retries it.
 */
async function runJob<T>(
  ctx: Ctx,
  jobKey: string,
  stepName: string,
  work: () => Promise<T>,
  succeeded: (value: T) => boolean = () => true,
): Promise<JobOutcome<T>> {
  const { store, config } = ctx;
  if (store.isJobCompleted(config.runId, jobKey)) {
    ctx.log(`skip ${jobKey}: already completed`);
    return { skipped: true };
  }
  const job = store.startJob(config.runId, jobKey, stepName);
  ctx.log(`start ${jobKey} (attempt ${job.attempt})`);
  await store.recordOmegaJournal({ runId: config.runId, jobKey, attempt: job.attempt, status: "started" });
  let value: T;
  try {
    value = await work();
  } catch (error) {
    store.failJob(config.runId, jobKey, errorText(error));
    await store.recordOmegaJournal({ runId: config.runId, jobKey, attempt: job.attempt, status: "failed", error: errorText(error) });
    throw error;
  }
  if (!succeeded(value)) {
    store.failJob(config.runId, jobKey, "step finished without a promotion (see checkpoint)");
    await store.recordOmegaJournal({ runId: config.runId, jobKey, attempt: job.attempt, status: "failed", error: "not promoted" });
    return { skipped: false, value };
  }
  store.completeJob(config.runId, jobKey, value);
  await store.recordOmegaJournal({ runId: config.runId, jobKey, attempt: job.attempt, status: "succeeded", result: { ok: true } });
  ctx.log(`done ${jobKey}`);
  if (config.simulateCrashAfterJob === jobKey) {
    ctx.log(`SIMULATED CRASH: sending SIGKILL to pid ${process.pid} after completed job ${jobKey}; rerun with --resume`);
    process.kill(process.pid, "SIGKILL");
  }
  return { skipped: false, value };
}

function writeCheckpointFile(ctx: Ctx, name: string, payload: unknown): void {
  const dir = join(ctx.config.runsDir, "checkpoints");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

// ---- QA gatekeeper ------------------------------------------------------------------------------------

interface QaOutcome {
  readonly ok: boolean;
  readonly infra: boolean;
  readonly failure: string;
  readonly checks: LocalChecksResult | undefined;
  readonly ruler: RulerSummary;
  readonly rulerResults: readonly QueryResult[];
  readonly extraResults: readonly QueryResult[];
}

const EMPTY_SUMMARY: RulerSummary = { total: 0, passed: 0, passRate: 0, avgF1: 0, unmatchedCount: 0, buckets: [] };

function qaFailure(failure: string, checks?: LocalChecksResult): QaOutcome {
  return { ok: false, infra: false, failure, checks, ruler: EMPTY_SUMMARY, rulerResults: [], extraResults: [] };
}

/** typecheck + test + build + secrets scan, then the Fixed Ruler (plus `extra` entries) and the no-regression rule. */
async function qaGate(ctx: Ctx, extra: readonly EvalEntry[] = []): Promise<QaOutcome> {
  const { config, store } = ctx;
  ctx.log("QA: typecheck + test + build + secrets scan");
  const checks = await runLocalChecks(config.repoRoot);
  if (!checks.ok) return qaFailure(`Local check failed at "${checks.failedStep ?? "?"}":\n${checks.output}`, checks);

  ctx.log(`QA: Fixed Ruler (${FIXED_RULER.length}) + ${extra.length} edge case(s)`);
  const all = await evaluateQueries(config.repoRoot, [...FIXED_RULER, ...extra], { signal: ctx.signal });
  const extraIds = new Set(extra.map((item) => item.id));
  const rulerResults = all.filter((result) => !extraIds.has(result.id));
  const extraResults = all.filter((result) => extraIds.has(result.id));
  const ruler = aggregateResults(rulerResults);
  if (all.length > 0 && all.filter(isInfraFailure).length * 2 >= all.length) {
    const sample = all.find(isInfraFailure)?.reason ?? "evaluator unavailable";
    return { ok: false, infra: true, failure: `evaluator unavailable (${sample})`, checks, ruler, rulerResults, extraResults };
  }

  const best = store.bestPromotedCheckpoint(config.runId);
  const baseline = best === undefined ? undefined : { passed: best.rulerPassed, avgF1: best.rulerAvgF1 };
  if (!rulerNotWorse(ruler, baseline)) {
    const failing = rulerResults.filter((result) => !result.passed).map((result) => `- "${result.query}": ${result.reason}`);
    return {
      ok: false,
      infra: false,
      failure: `Fixed Ruler regressed: ${ruler.passed}/${ruler.total} (avg F1 ${ruler.avgF1.toFixed(3)}) vs best promoted ${best?.rulerPassed ?? 0}/${best?.rulerTotal ?? 0} (avg F1 ${(best?.rulerAvgF1 ?? 0).toFixed(3)}). Failing ruler queries:\n${failing.join("\n")}`,
      checks,
      ruler,
      rulerResults,
      extraResults,
    };
  }
  return { ok: true, infra: false, failure: "", checks, ruler, rulerResults, extraResults };
}

// ---- promotion ----------------------------------------------------------------------------------------

interface PromotionResult {
  readonly ok: boolean;
  readonly sha: string;
  readonly sonarStatus: string;
  readonly sonarIssues: number;
  readonly note: string;
}

/** Commit + tag, then (unless --local-only) push and require the SonarQube Cloud gate. Undoes a failed promotion. */
async function promote(ctx: Ctx, tag: string, message: string, preSha: string): Promise<PromotionResult> {
  const { config } = ctx;
  const sha = await gitCommitAndTag(config.repoRoot, message, tag);
  if (config.localOnly) {
    return { ok: true, sha, sonarStatus: "skipped", sonarIssues: 0, note: "local-only: not pushed" };
  }
  const pushed = await gitPushWithTags(config.repoRoot);
  if (!pushed.ok) {
    await gitResetTo(config.repoRoot, preSha, tag);
    return { ok: false, sha: preSha, sonarStatus: "push_failed", sonarIssues: -1, note: `push failed: ${pushed.output}` };
  }
  ctx.log(`pushed ${sha.slice(0, 8)}; waiting for SonarQube Cloud`);
  const sonar = await checkSonarCloudGate(sha, SONAR_TIMEOUT_MS, { signal: ctx.signal });
  if (sonar.ok) {
    return { ok: true, sha, sonarStatus: sonar.status, sonarIssues: sonar.issues, note: sonar.message };
  }
  ctx.log(`SonarQube Cloud gate failed (${sonar.message}); reverting ${sha.slice(0, 8)}`);
  const reverted = await gitRevert(config.repoRoot, sha);
  if (reverted) await gitPushWithTags(config.repoRoot);
  return {
    ok: false,
    sha,
    sonarStatus: sonar.status,
    sonarIssues: sonar.issues,
    note: `sonar gate failed: ${sonar.message}${reverted ? " (commit reverted)" : " (REVERT FAILED, inspect manually)"}`,
  };
}

interface CheckpointFacts {
  readonly stepName: string;
  readonly tag: string | null;
  readonly sha: string | null;
  readonly qa: QaOutcome;
  readonly promoted: boolean;
  readonly sonarStatus: string;
  readonly sonarIssues: number;
  readonly edgePassed: number;
  readonly edgeTotal: number;
  readonly summary: string;
}

function recordCheckpoint(ctx: Ctx, facts: CheckpointFacts): void {
  const { ruler } = facts.qa;
  ctx.store.recordCheckpoint({
    runId: ctx.config.runId,
    stepName: facts.stepName,
    gitSha: facts.sha,
    gitTag: facts.tag,
    rulerPassRate: ruler.passRate,
    rulerPassed: ruler.passed,
    rulerTotal: ruler.total,
    rulerAvgF1: ruler.avgF1,
    unmatchedCount: ruler.unmatchedCount,
    edgeCasesPassed: facts.edgePassed,
    edgeCasesTotal: facts.edgeTotal,
    sonarStatus: facts.sonarStatus,
    sonarIssues: facts.sonarIssues,
    secretsCount: facts.qa.checks?.secretsCount ?? 0,
    promoted: facts.promoted,
    summary: facts.summary,
  });
  writeCheckpointFile(ctx, facts.tag ?? facts.stepName, {
    stepName: facts.stepName,
    tag: facts.tag,
    sha: facts.sha,
    promoted: facts.promoted,
    summary: facts.summary,
    ruler,
    rulerResults: facts.qa.rulerResults,
    edgeCases: facts.qa.extraResults,
  });
  refreshReport(ctx);
}

// ---- step 0: baseline -------------------------------------------------------------------------------

async function baselineJob(ctx: Ctx): Promise<{ readonly passed: number; readonly total: number }> {
  const { config } = ctx;
  const results = await evaluateQueries(config.repoRoot, FIXED_RULER, { signal: ctx.signal });
  const ruler = aggregateResults(results);
  const tag = "shift-00-baseline";
  const sha = await gitTagHead(config.repoRoot, tag, "shift baseline: Fixed Ruler before any shift change");
  const qa: QaOutcome = { ok: true, infra: false, failure: "", checks: undefined, ruler, rulerResults: results, extraResults: [] };
  recordCheckpoint(ctx, {
    stepName: tag,
    tag,
    sha,
    qa,
    promoted: true,
    sonarStatus: "",
    sonarIssues: 0,
    edgePassed: 0,
    edgeTotal: 0,
    summary: `baseline ${ruler.passed}/${ruler.total}, avg F1 ${ruler.avgF1.toFixed(3)}`,
  });
  await ctx.store.recordOmegaMemory(`Baseline Fixed Ruler: ${ruler.passed}/${ruler.total}, avg F1 ${ruler.avgF1.toFixed(3)}`, ["shift", "baseline"]);
  ctx.log(`baseline: ${ruler.passed}/${ruler.total} passed`);
  return { passed: ruler.passed, total: ruler.total };
}

// ---- steps 1-3: layers --------------------------------------------------------------------------------

interface LayerSpec {
  readonly jobKey: string;
  readonly stepName: string;
  readonly tag: string;
  readonly prompt: string;
}

const LAYERS: readonly LayerSpec[] = [
  { jobKey: "step-1-layer1-groups", stepName: "step-1-layer1-groups", tag: "shift-01-layer1", prompt: layer1Prompt() },
  { jobKey: "step-2-layer2-aliases", stepName: "step-2-layer2-aliases", tag: "shift-02-layer2", prompt: layer2Prompt() },
  { jobKey: "step-3-layer3-resolver", stepName: "step-3-layer3-resolver", tag: "shift-03-layer3", prompt: layer3Prompt() },
];

interface StepResult {
  readonly promoted: boolean;
  readonly note: string;
}

async function layerStep(ctx: Ctx, spec: LayerSpec): Promise<StepResult> {
  const { config } = ctx;
  const preSha = await gitHeadSha(config.repoRoot);
  let prompt = spec.prompt;
  let qa: QaOutcome = qaFailure("worker did not run");
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    ctx.log(`${spec.stepName}: Tirion build worker (attempt ${attempt}/2)`);
    const worker = await runTirionBuild(config.repoRoot, prompt, STEP_TIMEOUT_MS, { signal: ctx.signal, log: ctx.log });
    await abortIfSignalled(ctx);
    qa = worker.ok ? await qaGate(ctx) : qaFailure(`Tirion worker ${worker.status} (exit ${worker.exitCode}): ${worker.summary}\n${worker.stderr.slice(-1500)}`);
    await abortIfSignalled(ctx);
    if (qa.ok || qa.infra) break;
    ctx.log(`${spec.stepName}: QA failed: ${qa.failure.split("\n", 1)[0] ?? ""}`);
    prompt = retryPrompt(spec.prompt, qa.failure);
  }

  if (!qa.ok) {
    await gitRollback(config.repoRoot);
    ctx.log(`${spec.stepName}: rolled back (${qa.infra ? "evaluator unavailable" : "QA failed twice"})`);
    if (!qa.infra) {
      recordCheckpoint(ctx, { stepName: spec.stepName, tag: null, sha: preSha, qa, promoted: false, sonarStatus: "", sonarIssues: 0, edgePassed: 0, edgeTotal: 0, summary: `rolled back: ${qa.failure.split("\n", 1)[0] ?? ""}` });
    }
    await ctx.store.recordOmegaMemory(`${spec.stepName} rolled back: ${qa.failure.slice(0, 600)}`, ["shift", "rollback", spec.stepName]);
    return { promoted: false, note: qa.failure.slice(0, 300) };
  }

  const promotion = await promote(ctx, spec.tag, `shift: ${spec.stepName} (ruler ${qa.ruler.passed}/${qa.ruler.total})`, preSha);
  if (!promotion.ok) await gitRollback(config.repoRoot);
  recordCheckpoint(ctx, {
    stepName: spec.stepName,
    tag: promotion.ok ? spec.tag : null,
    sha: promotion.sha,
    qa,
    promoted: promotion.ok,
    sonarStatus: promotion.sonarStatus,
    sonarIssues: Math.max(0, promotion.sonarIssues),
    edgePassed: 0,
    edgeTotal: 0,
    summary: `${promotion.ok ? "promoted" : "not promoted"}: ${promotion.note}`,
  });
  await ctx.store.recordOmegaMemory(`${spec.stepName} ${promotion.ok ? "promoted" : "not promoted"} at ${promotion.sha.slice(0, 8)}: ruler ${qa.ruler.passed}/${qa.ruler.total}`, ["shift", spec.stepName]);
  return { promoted: promotion.ok, note: promotion.note };
}

// ---- steps 4-8: rounds --------------------------------------------------------------------------------

const entrySchema = z.object({
  id: z.string(),
  bucket: z.string(),
  query: z.string(),
  expectedCommandTypes: z.array(z.string()),
  expectedTermsAny: z.array(z.string()),
  minMatches: z.number(),
  requiredLaterality: z.enum(["l", "r", "both"]).nullable(),
});

const resultSchema = z.object({
  id: z.string(),
  bucket: z.string(),
  query: z.string(),
  passed: z.boolean(),
  precision: z.number(),
  recall: z.number(),
  f1: z.number(),
  matchedCount: z.number(),
  unmatchedCount: z.number(),
  returnedNames: z.array(z.string()),
  unmatchedNames: z.array(z.string()),
  reason: z.string(),
});

const stressSchema = z.object({
  category: z.string(),
  entries: z.array(entrySchema),
  results: z.array(resultSchema),
});

interface StressResult {
  readonly category: string;
  readonly entries: readonly EvalEntry[];
  readonly results: readonly QueryResult[];
}

const generatedSchema = z.array(
  z.object({
    query: z.string().min(3).max(200),
    expectedCommandTypes: z.array(z.enum(["focus", "isolate", "fade_others", "show", "hide"])).min(1),
    expectedTermsAny: z.array(z.string().min(2).max(60)).min(1).max(12),
    minMatches: z.number().int().min(1).max(60),
    requiredLaterality: z.enum(["l", "r", "both"]).nullish().transform((value) => value ?? null),
  }),
);

/** Parses Claude's JSON array of stress queries into entries; drops duplicates and (when names are known) unsatisfiable terms. */
export function parseGeneratedQueries(
  text: string,
  round: number,
  category: string,
  previousQueries: readonly string[],
  catalogNames: readonly string[],
): EvalEntry[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end <= start) throw new Error("stress generator returned no JSON array");
  const parsed = generatedSchema.parse(JSON.parse(text.slice(start, end + 1)));
  const seen = new Set(previousQueries.map((query) => query.trim().toLowerCase()));
  const entries: EvalEntry[] = [];
  for (const item of parsed) {
    const key = item.query.trim().toLowerCase();
    if (seen.has(key)) continue;
    if (catalogNames.length > 0 && !termsSatisfiable(catalogNames, item.expectedTermsAny)) continue;
    seen.add(key);
    entries.push({
      id: `r${round}-${entries.length + 1}`,
      bucket: category,
      query: item.query.trim(),
      expectedCommandTypes: item.expectedCommandTypes,
      expectedTermsAny: item.expectedTermsAny,
      minMatches: item.minMatches,
      requiredLaterality: item.requiredLaterality,
    });
    if (entries.length === 8) break;
  }
  return entries;
}

function previousStressQueries(ctx: Ctx): string[] {
  const queries: string[] = [];
  for (const job of ctx.store.listJobs(ctx.config.runId)) {
    if (!job.jobKey.endsWith("-stress") || job.resultJson === null) continue;
    const parsed = stressSchema.safeParse(JSON.parse(job.resultJson));
    if (parsed.success) queries.push(...parsed.data.entries.map((entry) => entry.query));
  }
  return queries;
}

/** Steps 4 + 5: Claude invents unseen queries, they are evaluated against the fresh app and failures become bugs. */
async function stressJob(ctx: Ctx, round: number): Promise<StressResult> {
  const { config, store } = ctx;
  const category = categoryForRound(round);
  const previous = previousStressQueries(ctx);
  const names = await loadCatalogNames(config.repoRoot);
  const prompt = stressGenerationPrompt({ category, round, previousQueries: previous, sampleNames: sampleNames(names, 160, round * 7919) });
  const generated = await runClaudePrompt(prompt, CLAUDE_TIMEOUT_MS, { signal: ctx.signal, log: ctx.log });
  if (!generated.ok) throw new Error(`stress generation failed: ${generated.summary || generated.stderr.slice(-300)}`);
  const entries = parseGeneratedQueries(generated.text, round, category, previous, names);
  if (entries.length === 0) throw new Error("stress generation produced no usable new queries");

  ctx.log(`round ${round} [${category}]: evaluating ${entries.length} new queries`);
  const results = await evaluateQueries(config.repoRoot, entries, { signal: ctx.signal });

  store.deleteBugsForRound(config.runId, round);
  for (const result of results.filter((item) => !item.passed && !isInfraFailure(item))) {
    store.recordBug({
      runId: config.runId,
      roundNum: round,
      category,
      queryText: result.query,
      failureReason: result.reason,
      unmatched: result.unmatchedNames,
      returnedNames: result.returnedNames,
    });
    await store.recordOmegaMemory(`Bug (round ${round}, ${category}): "${result.query}" → ${result.reason}`, ["shift", "bug", category]);
  }
  const failed = results.filter((item) => !item.passed).length;
  ctx.log(`round ${round}: ${results.length - failed}/${results.length} stress queries passed`);
  return { category, entries, results };
}

function readStress(ctx: Ctx, round: number): StressResult | undefined {
  const job = ctx.store.getJob(ctx.config.runId, `round-${round}-stress`);
  if (job?.resultJson === null || job === undefined) return undefined;
  const parsed = stressSchema.safeParse(JSON.parse(job.resultJson));
  return parsed.success ? parsed.data : undefined;
}

function clusterFailures(failures: readonly QueryResult[]): Array<{ readonly name: string; readonly items: QueryResult[] }> {
  const groups = new Map<string, QueryResult[]>();
  for (const failure of failures) {
    const name = clusterOf(failure);
    groups.set(name, [...(groups.get(name) ?? []), failure]);
  }
  return [...groups.entries()]
    .map(([name, items]) => ({ name, items }))
    .sort((a, b) => b.items.length - a.items.length)
    .slice(0, MAX_FIX_CLUSTERS);
}

interface FixResult {
  readonly promoted: boolean;
  readonly note: string;
}

/** Steps 6 + 7 + 8: fixers per failure cluster, QA testers, then promote or roll back. */
async function fixJob(ctx: Ctx, round: number, stress: StressResult): Promise<FixResult> {
  const { config, store } = ctx;
  const failing = stress.results.filter((result) => !result.passed && !isInfraFailure(result));
  const failingIds = new Set(failing.map((result) => result.id));
  const edgeEntries = stress.entries.filter((entry) => failingIds.has(entry.id));
  const roundBugs = store.listBugs(config.runId).filter((bug) => bug.roundNum === round);
  const preSha = await gitHeadSha(config.repoRoot);
  const clusters = clusterFailures(failing);
  const stepName = `round-${round}`;
  const tag = `shift-04-round-${round}`;

  const runFixers = async (extra?: string): Promise<void> => {
    for (const cluster of clusters) {
      ctx.log(`round ${round}: fixer for cluster "${cluster.name}" (${cluster.items.length} failure(s))`);
      const base = fixerPrompt({ cluster: cluster.name, failures: cluster.items });
      const worker = await runTirionBuild(config.repoRoot, extra === undefined ? base : retryPrompt(base, extra), FIXER_TIMEOUT_MS, { signal: ctx.signal, log: ctx.log });
      await abortIfSignalled(ctx);
      if (!worker.ok) ctx.log(`round ${round}: fixer "${cluster.name}" ended ${worker.status}: ${worker.summary.slice(0, 200)}`);
    }
  };

  const markBugs = (status: BugRecord["status"], sha: string | undefined, onlyFixed: ReadonlySet<string> | undefined): void => {
    for (const bug of roundBugs) {
      if (onlyFixed !== undefined && !onlyFixed.has(bug.queryText)) continue;
      store.updateBugStatus(bug.id, status, sha);
    }
  };

  await runFixers();
  if (!(await gitStatusDirty(config.repoRoot))) {
    ctx.log(`round ${round}: fixers made no changes`);
    return { promoted: false, note: "fixers made no changes" };
  }

  let qa = await qaGate(ctx, edgeEntries);
  await abortIfSignalled(ctx);
  if (!qa.ok && !qa.infra) {
    ctx.log(`round ${round}: QA failed, one retry with exact errors`);
    await runFixers(qa.failure);
    qa = await qaGate(ctx, edgeEntries);
    await abortIfSignalled(ctx);
  }

  const best = store.bestPromotedCheckpoint(config.runId);
  const edgePassed = qa.extraResults.filter((result) => result.passed).length;
  const rulerImproved =
    best === undefined || qa.ruler.passed > best.rulerPassed || (qa.ruler.passed === best.rulerPassed && qa.ruler.avgF1 > best.rulerAvgF1 + F1_EPSILON);
  const shouldPromote = qa.ok && (rulerImproved || edgePassed > 0);

  if (!shouldPromote) {
    await gitRollback(config.repoRoot);
    const why = qa.ok ? "no improvement on the ruler or the failed edge cases" : qa.failure.split("\n", 1)[0] ?? "QA failed";
    ctx.log(`round ${round}: rolled back (${why})`);
    markBugs("rolled_back", undefined, undefined);
    if (!qa.infra) {
      recordCheckpoint(ctx, { stepName, tag: null, sha: preSha, qa, promoted: false, sonarStatus: "", sonarIssues: 0, edgePassed, edgeTotal: edgeEntries.length, summary: `rolled back: ${why}` });
    }
    await store.recordOmegaMemory(`Round ${round} rolled back: ${why}`, ["shift", "rollback", `round-${round}`]);
    return { promoted: false, note: why };
  }

  const promotion = await promote(ctx, tag, `shift: round ${round} fixes (${stress.category}); ruler ${qa.ruler.passed}/${qa.ruler.total}, edge ${edgePassed}/${edgeEntries.length}`, preSha);
  if (!promotion.ok) {
    await gitRollback(config.repoRoot);
    markBugs("rolled_back", undefined, undefined);
  } else {
    const nowPassing = new Set(qa.extraResults.filter((result) => result.passed).map((result) => result.query));
    markBugs("fixed", promotion.sha, nowPassing);
  }
  recordCheckpoint(ctx, {
    stepName,
    tag: promotion.ok ? tag : null,
    sha: promotion.sha,
    qa,
    promoted: promotion.ok,
    sonarStatus: promotion.sonarStatus,
    sonarIssues: Math.max(0, promotion.sonarIssues),
    edgePassed,
    edgeTotal: edgeEntries.length,
    summary: `${promotion.ok ? "promoted" : "not promoted"}: ${promotion.note}`,
  });
  await store.recordOmegaMemory(
    `Round ${round} ${promotion.ok ? "promoted" : "not promoted"} at ${promotion.sha.slice(0, 8)}: ruler ${qa.ruler.passed}/${qa.ruler.total}, edge ${edgePassed}/${edgeEntries.length}`,
    ["shift", `round-${round}`],
  );
  return { promoted: promotion.ok, note: promotion.note };
}

async function runRound(ctx: Ctx, round: number): Promise<boolean> {
  const stress = await runJob(ctx, `round-${round}-stress`, `step-4-5-stress-r${round}`, () => stressJob(ctx, round));
  const data = stress.skipped ? readStress(ctx, round) : stress.value;
  if (data === undefined) return !stress.skipped;
  const failing = data.results.filter((result) => !result.passed && !isInfraFailure(result));
  if (failing.length === 0) {
    ctx.log(`round ${round}: no app failures to fix`);
    return !stress.skipped;
  }
  const fix = await runJob(ctx, `round-${round}-fix`, `step-6-8-fix-r${round}`, () => fixJob(ctx, round, data), (value) => value.promoted || value.note === "fixers made no changes");
  return !stress.skipped || !fix.skipped;
}

// ---- entry point --------------------------------------------------------------------------------------

/** Mario's overnight shift: baseline, layers 1-3, then stress / fix / QA / promote rounds. */
export async function runShift(config: ShiftConfig, store: ShiftStore, signal: AbortSignal, log: (message: string) => void): Promise<RunOutcome> {
  const ctx: Ctx = { config, store, signal, log: (message) => log(`[${new Date().toISOString()}] ${message}`) };
  const existed = store.getRun(config.runId) !== undefined;
  if (existed && !config.resume && !config.baselineOnly) {
    throw new Error(`Run "${config.runId}" already exists. Pass --resume to continue it or choose a new --run-id.`);
  }
  const run = store.getOrCreateRun(config.runId, {
    durationMinutes: config.durationMinutes,
    maxRounds: config.maxRounds,
    minRoundIntervalSec: config.minRoundIntervalSec,
    localOnly: config.localOnly,
    baselineOnly: config.baselineOnly,
  });

  if (config.resume && existed) {
    store.recordEvent(config.runId, "resume", "resumed after stop or crash");
    const interrupted = store.markInterruptedRunningJobs(config.runId);
    ctx.log(`resume: ${interrupted.length} interrupted job(s) will retry: ${interrupted.join(", ") || "none"}`);
    if (await gitStatusDirty(config.repoRoot)) {
      ctx.log("resume: rolling back partial edits left by the stopped run");
      await gitRollback(config.repoRoot);
    }
  } else if (!config.baselineOnly && (await gitStatusDirty(config.repoRoot))) {
    throw new Error("Working tree has uncommitted changes in apps/, shift/, scripts/ or data/knowledge/. Commit or stash them first: a rollback would destroy them.");
  }

  store.setRunStatus(config.runId, "running");
  const deadline = Date.parse(run.startedAt) + config.durationMinutes * 60_000;

  try {
    await runJob(ctx, "step-0-baseline", "shift-00-baseline", () => baselineJob(ctx));
    if (!config.baselineOnly) {
      for (const spec of LAYERS) {
        if (signal.aborted) throw new ShiftAbortedError();
        try {
          const outcome = await runJob(ctx, spec.jobKey, spec.stepName, () => layerStep(ctx, spec), (value) => value.promoted);
          if (!outcome.skipped) ctx.log(`${spec.stepName}: ${outcome.value.promoted ? "promoted" : "not promoted"}`);
        } catch (error) {
          if (error instanceof ShiftAbortedError) throw error;
          ctx.log(`${spec.stepName} failed: ${errorText(error)}`);
        }
      }
      for (let round = 1; round <= config.maxRounds && Date.now() < deadline; round += 1) {
        if (signal.aborted) throw new ShiftAbortedError();
        let didWork = false;
        try {
          didWork = await runRound(ctx, round);
        } catch (error) {
          if (error instanceof ShiftAbortedError) throw error;
          ctx.log(`round ${round} failed: ${errorText(error)}`);
          didWork = true;
          await gitRollback(config.repoRoot);
        }
        if (didWork && round < config.maxRounds && Date.now() < deadline) {
          ctx.log(`sleeping ${config.minRoundIntervalSec}s before the next round`);
          await sleep(config.minRoundIntervalSec * 1000, signal);
        }
      }
    }
    store.setRunStatus(config.runId, "completed");
    return "completed";
  } catch (error) {
    if (error instanceof ShiftAbortedError || signal.aborted) {
      store.setRunStatus(config.runId, "aborted");
      ctx.log("shift stopped by signal; resume with --resume");
      return "aborted";
    }
    store.setRunStatus(config.runId, "failed");
    throw error;
  } finally {
    refreshReport(ctx);
  }
}
