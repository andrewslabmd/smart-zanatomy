import { z } from "zod";
import { runProcess } from "./exec.js";
import { buildSafeEnv } from "./safety.js";

export type RulerBucket = "exact" | "groups" | "synonyms" | "multilingual" | "typos" | "laterality_and_compound";
export type Laterality = "l" | "r" | "both" | null;

/** One evaluated query: the fixed ruler and the per-round stress tests share this shape. */
export interface EvalEntry {
  readonly id: string;
  readonly bucket: string;
  readonly query: string;
  /** A command of any of these types must be emitted and carry the names that are scored. */
  readonly expectedCommandTypes: readonly string[];
  /** Case-insensitive substrings; a returned raw mesh name is relevant when it contains any of them. */
  readonly expectedTermsAny: readonly string[];
  /** Minimum number of relevant returned names. */
  readonly minMatches: number;
  readonly requiredLaterality: Laterality;
}

export interface RulerEntry extends EvalEntry {
  readonly bucket: RulerBucket;
}

export interface EvalCommand {
  readonly type: string;
  readonly names?: readonly string[] | undefined;
}

export interface EvalResponse {
  readonly reply?: string | undefined;
  readonly commands: readonly EvalCommand[];
  readonly matchedRawNames: readonly string[];
  readonly unmatchedNames: readonly string[];
  readonly modelError?: string | undefined;
}

export interface QueryResult {
  readonly id: string;
  readonly bucket: string;
  readonly query: string;
  readonly passed: boolean;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly matchedCount: number;
  readonly unmatchedCount: number;
  readonly returnedNames: readonly string[];
  readonly unmatchedNames: readonly string[];
  readonly reason: string;
}

/** A query only passes when at least this share of the returned names is relevant (no whole-skeleton dumps). */
export const MIN_PRECISION = 0.5;

const SHOW_TYPES = ["isolate", "focus", "show"] as const;
const ISOLATE_TYPES = ["isolate", "focus"] as const;
const FOCUS_TYPES = ["focus", "isolate"] as const;
const FADE_TYPES = ["fade_others"] as const;
/** Deep structures must be shown with the surroundings faded (or isolated): an opaque `show` can never pass. */
const REVEAL_DEEP_TYPES = ["fade_others", "isolate"] as const;

const HEART_TERMS = ["heart", "cardiac", "atrium", "atria", "ventricle", "aortic valve", "mitral", "tricuspid", "coronary"] as const;
const SKULL_TERMS = ["skull", "cranium", "cranial", "frontal bone", "parietal bone", "occipital bone", "temporal bone", "sphenoid", "ethmoid", "mandible", "maxilla", "zygomatic"] as const;

function entry(
  id: string,
  bucket: RulerBucket,
  query: string,
  expectedCommandTypes: readonly string[],
  expectedTermsAny: readonly string[],
  minMatches: number,
  requiredLaterality: Laterality,
): RulerEntry {
  return { id, bucket, query, expectedCommandTypes, expectedTermsAny, minMatches, requiredLaterality };
}

/** The Fixed Ruler: 25 curated queries across 6 buckets. Never edit these to make a score look better. */
export const FIXED_RULER: readonly RulerEntry[] = [
  entry("exact-1", "exact", "isolate the left biceps brachii", ISOLATE_TYPES, ["biceps brachii"], 1, "l"),
  entry("exact-2", "exact", "show the right femur", SHOW_TYPES, ["femur"], 1, "r"),
  entry("exact-3", "exact", "focus the left clavicle", FOCUS_TYPES, ["clavicle"], 1, "l"),
  entry("exact-4", "exact", "show the sternum", SHOW_TYPES, ["sternum"], 1, null),

  entry("groups-1", "groups", "show the heart", REVEAL_DEEP_TYPES, HEART_TERMS, 6, null),
  entry("groups-2", "groups", "isolate the brain", ISOLATE_TYPES, ["brain", "cerebr", "cerebell", "midbrain", "pons", "medulla", "gyrus"], 8, null),
  entry("groups-3", "groups", "show the skull", REVEAL_DEEP_TYPES, SKULL_TERMS, 8, null),
  entry("groups-4", "groups", "isolate the liver", ISOLATE_TYPES, ["liver", "hepatic"], 2, null),
  entry("groups-5", "groups", "show the left lung", REVEAL_DEEP_TYPES, ["lung", "bronch", "pulmonary"], 4, "l"),
  entry("groups-6", "groups", "isolate the rotator cuff", ISOLATE_TYPES, ["supraspinatus", "infraspinatus", "teres minor", "subscapularis"], 4, null),

  entry("synonyms-1", "synonyms", "show the kneecap", SHOW_TYPES, ["patella"], 1, null),
  entry("synonyms-2", "synonyms", "isolate the collarbone", ISOLATE_TYPES, ["clavicle"], 1, null),
  entry("synonyms-3", "synonyms", "show the hamstrings", SHOW_TYPES, ["biceps femoris", "semitendinosus", "semimembranosus"], 2, null),
  entry("synonyms-4", "synonyms", "show the quadriceps", SHOW_TYPES, ["rectus femoris", "vastus"], 2, null),
  entry("synonyms-5", "synonyms", "show the windpipe", SHOW_TYPES, ["trachea"], 1, null),

  entry("multilingual-1", "multilingual", "muestra el corazón", SHOW_TYPES, HEART_TERMS, 1, null),
  entry("multilingual-2", "multilingual", "show femur sinistrum", SHOW_TYPES, ["femur"], 1, "l"),
  entry("multilingual-3", "multilingual", "muestra el cráneo", SHOW_TYPES, SKULL_TERMS, 1, null),
  entry("multilingual-4", "multilingual", "show musculus biceps brachii", SHOW_TYPES, ["biceps brachii"], 1, null),

  entry("typos-1", "typos", "show the femor", SHOW_TYPES, ["femur"], 1, null),
  entry("typos-2", "typos", "isolate bicepts", ISOLATE_TYPES, ["biceps"], 1, null),
  entry("typos-3", "typos", "show the clavicl", SHOW_TYPES, ["clavicle"], 1, null),

  entry("laterality_and_compound-1", "laterality_and_compound", "show the right kidney", SHOW_TYPES, ["kidney", "renal"], 1, "r"),
  entry("laterality_and_compound-2", "laterality_and_compound", "show both clavicles", SHOW_TYPES, ["clavicle"], 2, "both"),
  entry("laterality_and_compound-3", "laterality_and_compound", "fade everything except the heart", FADE_TYPES, HEART_TERMS, 2, null),
];

/** `l` / `r` from a raw name's `.l` / `.r` suffix or a whole-word left/right; null for midline names. */
export function lateralityOf(rawName: string): "l" | "r" | null {
  const lower = rawName.toLowerCase();
  if (lower.endsWith(".l") || /\bleft\b/.test(lower)) return "l";
  if (lower.endsWith(".r") || /\bright\b/.test(lower)) return "r";
  return null;
}

function namesOf(command: EvalCommand): readonly string[] {
  return command.names ?? [];
}

function isRelevant(name: string, terms: readonly string[], laterality: Laterality): boolean {
  const lower = name.toLowerCase();
  if (!terms.some((term) => lower.includes(term.toLowerCase()))) return false;
  const side = lateralityOf(name);
  if (laterality === "l" || laterality === "r") return side === laterality;
  if (laterality === "both") return side !== null;
  return true;
}

function failed(base: Pick<QueryResult, "id" | "bucket" | "query">, reason: string, extra: Partial<QueryResult> = {}): QueryResult {
  return {
    ...base,
    passed: false,
    precision: 0,
    recall: 0,
    f1: 0,
    matchedCount: 0,
    unmatchedCount: 0,
    returnedNames: [],
    unmatchedNames: [],
    reason,
    ...extra,
  };
}

/**
 * Scores one response against its entry.
 * precision = relevant returned names / returned names;
 * recall    = relevant returned names / max(minMatches, 1), capped at 1 (the catalog has no per-query ground truth).
 */
export function scoreQuery(item: EvalEntry, response: EvalResponse | null): QueryResult {
  const base = { id: item.id, bucket: item.bucket, query: item.query };
  if (response === null) return failed(base, "no response from the evaluator");
  if (response.modelError !== undefined && response.modelError !== "") {
    return failed(base, `model error: ${response.modelError}`, { unmatchedNames: [...response.unmatchedNames], unmatchedCount: response.unmatchedNames.length });
  }

  const unmatchedNames = [...response.unmatchedNames];
  const typed = response.commands.filter((command) => item.expectedCommandTypes.includes(command.type) && namesOf(command).length > 0);
  const returnedNames = [...new Set(typed.flatMap((command) => namesOf(command)))];
  const relevant = returnedNames.filter((name) => isRelevant(name, item.expectedTermsAny, item.requiredLaterality));

  const precision = returnedNames.length === 0 ? 0 : relevant.length / returnedNames.length;
  const recall = Math.min(1, relevant.length / Math.max(item.minMatches, 1));
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  const reasons: string[] = [];
  if (typed.length === 0) {
    const emitted = response.commands.map((command) => command.type).join(", ") || "none";
    reasons.push(`no valid ${item.expectedCommandTypes.join("/")} command with names (emitted: ${emitted})`);
  }
  if (unmatchedNames.length > 0) reasons.push(`${unmatchedNames.length} unmatched name(s)`);

  const sides = new Set(returnedNames.map(lateralityOf));
  if (item.requiredLaterality === "l" && sides.has("r")) reasons.push("wrong laterality: right-side names returned for a left request");
  if (item.requiredLaterality === "r" && sides.has("l")) reasons.push("wrong laterality: left-side names returned for a right request");
  if (item.requiredLaterality === "both" && !(sides.has("l") && sides.has("r"))) reasons.push("laterality: both sides were requested but only one was returned");

  if (typed.length > 0 && relevant.length < item.minMatches) {
    reasons.push(`only ${relevant.length} relevant name(s), need ${item.minMatches}`);
  }
  if (returnedNames.length > 0 && precision < MIN_PRECISION) {
    reasons.push(`precision ${precision.toFixed(2)} below ${MIN_PRECISION}`);
  }

  return {
    ...base,
    passed: reasons.length === 0,
    precision,
    recall,
    f1,
    matchedCount: relevant.length,
    unmatchedCount: unmatchedNames.length,
    returnedNames,
    unmatchedNames,
    reason: reasons.length === 0 ? "ok" : reasons.join("; "),
  };
}

export interface BucketSummary {
  readonly bucket: string;
  readonly total: number;
  readonly passed: number;
  readonly avgF1: number;
}

export interface RulerSummary {
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly avgF1: number;
  readonly unmatchedCount: number;
  readonly buckets: readonly BucketSummary[];
}

export function aggregateResults(results: readonly QueryResult[]): RulerSummary {
  const byBucket = new Map<string, QueryResult[]>();
  for (const result of results) {
    const list = byBucket.get(result.bucket) ?? [];
    list.push(result);
    byBucket.set(result.bucket, list);
  }
  const average = (values: readonly number[]): number => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);
  const passed = results.filter((result) => result.passed).length;
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    avgF1: average(results.map((result) => result.f1)),
    unmatchedCount: results.reduce((sum, result) => sum + result.unmatchedCount, 0),
    buckets: [...byBucket.entries()].map(([bucket, list]) => ({
      bucket,
      total: list.length,
      passed: list.filter((result) => result.passed).length,
      avgF1: average(list.map((result) => result.f1)),
    })),
  };
}

/** True when `candidate` does not regress below `best` (more passes, or equal passes with no lower avg F1). */
export function rulerNotWorse(candidate: RulerSummary, best: { readonly passed: number; readonly avgF1: number } | undefined): boolean {
  if (best === undefined) return true;
  if (candidate.passed !== best.passed) return candidate.passed > best.passed;
  return candidate.avgF1 >= best.avgF1 - 1e-9;
}

// ---- child evaluator ------------------------------------------------------------------------------

const evalResponseSchema = z.object({
  reply: z.string().optional(),
  commands: z.array(z.object({ type: z.string(), names: z.array(z.string()).optional() }).passthrough()).default([]),
  matchedRawNames: z.array(z.string()).default([]),
  unmatchedNames: z.array(z.string()).default([]),
  modelError: z.string().optional(),
});

const evalOutputSchema = z.array(
  z.object({
    id: z.string(),
    response: evalResponseSchema.nullable(),
    error: z.string().optional(),
  }),
);

export const RESULT_MARKER = "__SHIFT_RESULT__";

/**
 * Runs in a fresh `node --import tsx` process inside the repo, so every evaluation loads the current
 * glbCatalog.ts / assistant.ts from disk (no module cache survives a Tirion edit).
 */
const EVALUATOR_SCRIPT = `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const root = process.env.SHIFT_REPO_ROOT;
const concurrency = Math.max(1, Number(process.env.SHIFT_EVAL_CONCURRENCY ?? "3"));
const maxAttempts = Math.max(1, Number(process.env.SHIFT_EVAL_ATTEMPTS ?? "3"));
const load = (file) => import(pathToFileURL(join(root, "apps", "api", "src", file)).href);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const queries = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const { loadCatalog } = await load("glbCatalog.ts");
const { handleChat, runClaude } = await load("assistant.ts");
const catalog = await loadCatalog(join(root, "data", "exported", "z-anatomy-raw.glb"));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function evaluate(item) {
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const outcome = await handleChat({ message: item.query }, catalog, runClaude);
      last = { id: item.id, response: outcome.body };
      if (!outcome.body.modelError) return last;
    } catch (error) {
      last = { id: item.id, response: null, error: error instanceof Error ? error.message : String(error) };
    }
    if (attempt < maxAttempts) await pause(10000 * attempt);
  }
  return last;
}
const results = new Array(queries.length);
let next = 0;
async function worker() {
  for (;;) {
    const index = next++;
    if (index >= queries.length) return;
    results[index] = await evaluate(queries[index]);
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, queries.length) }, worker));
process.stdout.write("\\n${RESULT_MARKER}" + JSON.stringify(results) + "\\n");
`;

export interface EvaluateOptions {
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
}

/** Parses the evaluator's stdout. Exported for tests. */
export function parseEvaluatorOutput(stdout: string): z.infer<typeof evalOutputSchema> {
  const index = stdout.lastIndexOf(RESULT_MARKER);
  if (index === -1) throw new Error("evaluator produced no result marker");
  const line = stdout.slice(index + RESULT_MARKER.length).split("\n", 1)[0] ?? "";
  return evalOutputSchema.parse(JSON.parse(line));
}

/**
 * Evaluates queries against the CURRENT app code on disk with the real model (`runClaude`).
 * Never throws for a model/evaluator failure: such queries come back as failed results with a reason.
 */
export async function evaluateQueries(repoRoot: string, queries: readonly EvalEntry[], options: EvaluateOptions = {}): Promise<QueryResult[]> {
  if (queries.length === 0) return [];
  const env = buildSafeEnv(process.env, {
    SHIFT_REPO_ROOT: repoRoot,
    SHIFT_EVAL_CONCURRENCY: String(options.concurrency ?? 3),
  });
  const payload = JSON.stringify(queries.map((item) => ({ id: item.id, query: item.query })));
  const processResult = await runProcess(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", EVALUATOR_SCRIPT],
    {
      cwd: repoRoot,
      env,
      stdin: payload,
      timeoutMs: options.timeoutMs ?? 20 * 60_000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    },
  );

  let parsed: z.infer<typeof evalOutputSchema>;
  try {
    parsed = parseEvaluatorOutput(processResult.stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const why = processResult.timedOut ? "evaluator timed out" : `evaluator failed (exit ${processResult.code}): ${detail}; ${processResult.stderr.slice(-400)}`;
    return queries.map((item) => scoreQuery(item, { commands: [], matchedRawNames: [], unmatchedNames: [], modelError: why }));
  }

  const byId = new Map(parsed.map((item) => [item.id, item]));
  return queries.map((item) => {
    const found = byId.get(item.id);
    if (found === undefined) return scoreQuery(item, null);
    if (found.response === null) {
      return scoreQuery(item, { commands: [], matchedRawNames: [], unmatchedNames: [], modelError: found.error ?? "evaluator error" });
    }
    return scoreQuery(item, found.response);
  });
}
