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
  type SonarGateResult,
} from "./gates.js";
import {
  categoryForRound,
  clusterOf,
  fixerPrompt,
  layer1Prompt,
  layer2Prompt,
  layer3Prompt,
  retryPrompt,
  sonarFixPrompt,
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
import { runClaudePrompt, runTirionBuild, type WorkerOptions } from "./runner.js";
import { sleep } from "./safety.js";
import type { BugRecord, ShiftStore } from "./store.js";
import {
  isVisualPass,
  runVisualQaBatch,
  summarizeVisualBatch,
  VISUAL_CANARIES,
  type VisualBatchOutcome,
  type VisualCheckResult,
  type VisualPhase,
  type VisualQuery,
} from "./visualQa.js";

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
const MAX_SONAR_FIX_RETRIES = 2;
const LAYER3_STEP = "step-3-layer3-resolver";
const LAYER3_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_ATTEMPTS = 2;
const LAYER3_MIN_VISUAL_PASSES = 5;
const LAYER3_REQUIRED_VISUAL_IDS = ["heart-en", "corazon-es"] as const;
const MAX_EDGE_VISUAL_SAMPLES = 3;

// ---- helpers ------------------------------------------------------------------------------------------

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Options every Claude / Tirion worker gets: abort signal, logging and account-rotation bookkeeping. */
function workerOpts(ctx: Ctx): WorkerOptions {
  return {
    signal: ctx.signal,
    log: ctx.log,
    onAccountRotation: (from, to) => ctx.store.recordEvent(ctx.config.runId, "account_rotation", `${from} -> ${to}`),
  };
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

// ---- visual 3D QA ---------------------------------------------------------------------------------------

/** Runs a batch in headless Chrome, judges every frame and records every result in the store. */
async function visualBatch(ctx: Ctx, stepName: string, phase: VisualPhase, queries: readonly VisualQuery[]): Promise<VisualBatchOutcome> {
  const { config, store } = ctx;
  const outcome = await runVisualQaBatch(config.repoRoot, join(config.runsDir, "screenshots"), stepName, phase, queries, workerOpts(ctx));
  for (const result of outcome.results) {
    store.recordVisualCheck({
      runId: config.runId,
      stepName,
      queryId: result.queryId,
      queryText: result.queryText,
      phase,
      screenshotPath: result.screenshotPath,
      pillText: result.pillText,
      commandsSummary: result.commandsSummary,
      verdict: result.verdict.verdict,
      targetVisible: result.verdict.targetVisible,
      occluded: result.verdict.occludedByOuterTissue,
      anatomyCorrect: result.verdict.anatomyCorrect,
      reason: result.verdict.reason,
    });
  }
  const summary = summarizeVisualBatch(outcome.results);
  const suffix = outcome.skipped ? ` (skipped: ${outcome.warning})` : "";
  ctx.log(`visual QA ${stepName}/${phase}: ${summary.passed}/${summary.total} passed${suffix}`);
  return outcome;
}

/** True when the batch says nothing about the app: skipped, empty, or half of it failed for tooling reasons. */
function visualInconclusive(outcome: VisualBatchOutcome): boolean {
  const { results } = outcome;
  return outcome.skipped || results.length === 0 || results.filter((result) => result.infra).length * 2 >= results.length;
}

function visualFailureLine(result: VisualCheckResult): string {
  const { verdict } = result;
  return `- "${result.queryText}" (${result.queryId}): ${verdict.reason} [verdict=${verdict.verdict}, targetVisible=${verdict.targetVisible}, occludedByOuterTissue=${verdict.occludedByOuterTissue}, anatomyCorrect=${verdict.anatomyCorrect}]`;
}

/** Layer 3 needs at least 5/6 canaries and BOTH heart canaries (English and Spanish). Null when it passes. */
function layer3VisualFailure(results: readonly VisualCheckResult[]): string | null {
  const summary = summarizeVisualBatch(results);
  const byId = new Map(results.map((result) => [result.queryId, result]));
  const heartFailed = LAYER3_REQUIRED_VISUAL_IDS.some((id) => {
    const found = byId.get(id);
    return found === undefined || !isVisualPass(found.verdict);
  });
  if (summary.passed >= LAYER3_MIN_VISUAL_PASSES && !heartFailed) return null;
  const need = `need ${LAYER3_MIN_VISUAL_PASSES}/${summary.total} including ${LAYER3_REQUIRED_VISUAL_IDS.join(" and ")}`;
  return `Visual 3D QA failed: ${summary.passed}/${summary.total} canaries passed (${need}). Fix the real visibility / grouping problem (the target must be visible, not hidden behind opaque outer tissue, and anatomically correct). Failing canaries:\n${summary.failed.map(visualFailureLine).join("\n")}`;
}

/** After the text QA of Layer 3 passed, the 3D result must also look right in a real browser. */
async function layer3VisualGate(ctx: Ctx, spec: LayerSpec, qa: QaOutcome): Promise<QaOutcome> {
  if (spec.stepName !== LAYER3_STEP || !qa.ok) return qa;
  const outcome = await visualBatch(ctx, spec.stepName, "after", VISUAL_CANARIES);
  if (visualInconclusive(outcome)) {
    ctx.log(`${spec.stepName}: visual QA inconclusive, not gating on it`);
    return qa;
  }
  const failure = layer3VisualFailure(outcome.results);
  return failure === null ? qa : { ...qa, ok: false, failure };
}

function edgeExpectedDescription(query: string): string {
  return `The anatomical structure(s) requested by ${JSON.stringify(query)} clearly visible and framed, on the requested side, NOT hidden behind opaque outer tissue`;
}

interface EdgeVisual {
  /** Queries that were judged conclusively. */
  readonly sampled: ReadonlySet<string>;
  readonly passed: ReadonlySet<string>;
  readonly failed: readonly VisualCheckResult[];
}

const NO_EDGE_VISUAL: EdgeVisual = { sampled: new Set<string>(), passed: new Set<string>(), failed: [] };

/** Judges up to 3 newly passing edge cases in the real app. */
async function edgeVisualCheck(ctx: Ctx, round: number, qa: QaOutcome): Promise<EdgeVisual> {
  if (!qa.ok) return NO_EDGE_VISUAL;
  const sample = qa.extraResults.filter((result) => result.passed).slice(0, MAX_EDGE_VISUAL_SAMPLES);
  if (sample.length === 0) return NO_EDGE_VISUAL;
  const queries = sample.map((result) => ({ id: result.id, query: result.query, expectedDescription: edgeExpectedDescription(result.query) }));
  const outcome = await visualBatch(ctx, `round-${round}`, "after", queries);
  if (visualInconclusive(outcome)) return NO_EDGE_VISUAL;
  const summary = summarizeVisualBatch(outcome.results);
  const failedIds = new Set(summary.failed.map((result) => result.queryId));
  const passedQueries = sample.filter((result) => !failedIds.has(result.id)).map((result) => result.query);
  return { sampled: new Set(sample.map((result) => result.query)), passed: new Set(passedQueries), failed: summary.failed };
}

// ---- promotion ----------------------------------------------------------------------------------------

interface PromotionResult {
  readonly ok: boolean;
  readonly sha: string;
  readonly sonarStatus: string;
  readonly sonarIssues: number;
  readonly note: string;
}

function canFixSonarIssues(sonar: SonarGateResult): boolean {
  return sonar.issues > 0 && sonar.issueDetails.length > 0;
}

/**
 * One Tirion attempt at the open SonarQube issues: fix, re-run the whole QA gate, then commit and push.
 * Returns the new HEAD sha, or undefined when the attempt produced nothing promotable (tree restored).
 */
async function sonarFixAttempt(
  ctx: Ctx,
  tag: string,
  retry: number,
  sonar: SonarGateResult,
  extra: readonly EvalEntry[],
  pushedShas: string[],
): Promise<string | undefined> {
  const { config } = ctx;
  ctx.log(`SonarQube: Tirion fix retry ${retry}/${MAX_SONAR_FIX_RETRIES} for ${sonar.issueDetails.length} issue(s)`);
  const worker = await runTirionBuild(config.repoRoot, sonarFixPrompt(sonar.issueDetails), FIXER_TIMEOUT_MS, workerOpts(ctx));
  await abortIfSignalled(ctx);
  if (!worker.ok || !(await gitStatusDirty(config.repoRoot))) {
    ctx.log(`SonarQube fix retry ${retry}: ${worker.ok ? "no changes were made" : `worker ended ${worker.status}`}`);
    await gitRollback(config.repoRoot);
    return undefined;
  }
  const qa = await qaGate(ctx, extra);
  await abortIfSignalled(ctx);
  if (!qa.ok) {
    ctx.log(`SonarQube fix retry ${retry}: QA failed (${qa.failure.split("\n", 1)[0] ?? ""}); stopping retries`);
    await gitRollback(config.repoRoot);
    return undefined;
  }
  const sha = await gitCommitAndTag(config.repoRoot, `shift: fix sonar issues for ${tag} (retry ${retry})`, tag);
  const pushed = await gitPushWithTags(config.repoRoot);
  if (!pushed.ok) {
    ctx.log(`SonarQube fix retry ${retry}: push failed: ${pushed.output}`);
    await gitResetTo(config.repoRoot, pushedShas[pushedShas.length - 1] ?? sha, tag);
    return undefined;
  }
  pushedShas.push(sha);
  return sha;
}

/** Reverts every pushed commit, newest first, and pushes the reverts. True when every revert applied. */
async function revertPushed(ctx: Ctx, pushedShas: readonly string[]): Promise<boolean> {
  let allReverted = true;
  let anyReverted = false;
  for (const sha of [...pushedShas].reverse()) {
    if (await gitRevert(ctx.config.repoRoot, sha)) anyReverted = true;
    else allReverted = false;
  }
  if (anyReverted) await gitPushWithTags(ctx.config.repoRoot);
  return allReverted;
}

/**
 * Commit + tag, then (unless --local-only) push and require the SonarQube Cloud gate. While SonarQube reports
 * open issues, Tirion gets up to 2 fix retries (each re-checked by the full QA gate and pushed). A promotion that
 * still fails is undone by reverting every pushed commit.
 */
async function promote(ctx: Ctx, tag: string, message: string, preSha: string, extra: readonly EvalEntry[] = []): Promise<PromotionResult> {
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
  const pushedShas = [sha];
  let sonar = await checkSonarCloudGate(sha, SONAR_TIMEOUT_MS, { signal: ctx.signal });
  let retries = 0;
  while (!sonar.ok && canFixSonarIssues(sonar) && retries < MAX_SONAR_FIX_RETRIES) {
    retries += 1;
    const fixSha = await sonarFixAttempt(ctx, tag, retries, sonar, extra, pushedShas);
    if (fixSha === undefined) break;
    ctx.log(`pushed sonar fix ${fixSha.slice(0, 8)}; waiting for SonarQube Cloud`);
    sonar = await checkSonarCloudGate(fixSha, SONAR_TIMEOUT_MS, { signal: ctx.signal });
  }
  const latestSha = pushedShas[pushedShas.length - 1] ?? sha;
  if (sonar.ok) {
    const note = retries === 0 ? sonar.message : `${sonar.message} (after ${retries} SonarQube fix retr${retries === 1 ? "y" : "ies"})`;
    return { ok: true, sha: latestSha, sonarStatus: sonar.status, sonarIssues: 0, note };
  }
  ctx.log(`SonarQube Cloud gate failed (${sonar.message}); reverting ${pushedShas.length} pushed commit(s)`);
  const reverted = await revertPushed(ctx, pushedShas);
  return {
    ok: false,
    sha: latestSha,
    sonarStatus: sonar.status,
    sonarIssues: sonar.issues,
    note: `sonar gate failed: ${sonar.message}${reverted ? " (commits reverted)" : " (REVERT FAILED, inspect manually)"}`,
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
  const visual = await visualBatch(ctx, tag, "before", VISUAL_CANARIES);
  const visualSummary = summarizeVisualBatch(visual.results);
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
    summary: `baseline ${ruler.passed}/${ruler.total}, avg F1 ${ruler.avgF1.toFixed(3)}, visual ${visualSummary.passed}/${visualSummary.total}`,
  });
  await ctx.store.recordOmegaMemory(
    `Baseline Fixed Ruler: ${ruler.passed}/${ruler.total}, avg F1 ${ruler.avgF1.toFixed(3)}; visual ${visualSummary.passed}/${visualSummary.total}`,
    ["shift", "baseline"],
  );
  ctx.log(`baseline: ${ruler.passed}/${ruler.total} passed, visual ${visualSummary.passed}/${visualSummary.total}`);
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
  { jobKey: LAYER3_STEP, stepName: LAYER3_STEP, tag: "shift-03-layer3", prompt: layer3Prompt() },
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
  const maxAttempts = spec.stepName === LAYER3_STEP ? LAYER3_MAX_ATTEMPTS : DEFAULT_MAX_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    ctx.log(`${spec.stepName}: Tirion build worker (attempt ${attempt}/${maxAttempts})`);
    const worker = await runTirionBuild(config.repoRoot, prompt, STEP_TIMEOUT_MS, workerOpts(ctx));
    await abortIfSignalled(ctx);
    qa = worker.ok ? await qaGate(ctx) : qaFailure(`Tirion worker ${worker.status} (exit ${worker.exitCode}): ${worker.summary}\n${worker.stderr.slice(-1500)}`);
    await abortIfSignalled(ctx);
    qa = await layer3VisualGate(ctx, spec, qa);
    await abortIfSignalled(ctx);
    if (qa.ok || qa.infra) break;
    ctx.log(`${spec.stepName}: QA failed: ${qa.failure.split("\n", 1)[0] ?? ""}`);
    prompt = retryPrompt(spec.prompt, qa.failure);
  }

  if (!qa.ok) {
    await gitRollback(config.repoRoot);
    ctx.log(`${spec.stepName}: rolled back (${qa.infra ? "evaluator unavailable" : `QA failed ${maxAttempts} times`})`);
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
  const generated = await runClaudePrompt(prompt, CLAUDE_TIMEOUT_MS, workerOpts(ctx));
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
      const worker = await runTirionBuild(config.repoRoot, extra === undefined ? base : retryPrompt(base, extra), FIXER_TIMEOUT_MS, workerOpts(ctx));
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

  let visual = await edgeVisualCheck(ctx, round, qa);
  if (visual.failed.length > 0) {
    ctx.log(`round ${round}: ${visual.failed.length} edge case(s) failed the Vision Judge, one retry with the visual critique`);
    await runFixers(`Visual 3D QA failed for newly passing edge cases:\n${visual.failed.map(visualFailureLine).join("\n")}`);
    qa = await qaGate(ctx, edgeEntries);
    await abortIfSignalled(ctx);
    visual = await edgeVisualCheck(ctx, round, qa);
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

  const promotion = await promote(ctx, tag, `shift: round ${round} fixes (${stress.category}); ruler ${qa.ruler.passed}/${qa.ruler.total}, edge ${edgePassed}/${edgeEntries.length}`, preSha, edgeEntries);
  if (!promotion.ok) {
    await gitRollback(config.repoRoot);
    markBugs("rolled_back", undefined, undefined);
  } else {
    // A bug counts as fixed once it passed the text QA and, when it was in the visual sample, the Vision Judge too.
    const nowPassing = new Set(
      qa.extraResults.filter((result) => result.passed && (!visual.sampled.has(result.query) || visual.passed.has(result.query))).map((result) => result.query),
    );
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
  store.getOrCreateRun(config.runId, {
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
  // Every continuous run (fresh or resumed) gets the full requested wall-clock duration.
  const deadline = Date.now() + config.durationMinutes * 60_000;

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
