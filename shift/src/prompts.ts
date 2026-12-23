import type { SonarIssueDetail } from "./gates.js";
import type { QueryResult } from "./ruler.js";

export const STRESS_CATEGORIES = [
  "organ_subregions",
  "clinical_synonyms",
  "multilingual_ta2",
  "typos_and_phonetic",
  "laterality_edge_cases",
  "compound_multi_commands",
  "vascular_and_nerves",
  "joints_and_ligaments",
] as const;

export type StressCategory = (typeof STRESS_CATEGORIES)[number];

export function categoryForRound(round: number): StressCategory {
  const index = (Math.max(1, round) - 1) % STRESS_CATEGORIES.length;
  return STRESS_CATEGORIES[index] ?? "organ_subregions";
}

/** Rules every Tirion worker gets, whatever the step. */
const COMMON_RULES = `
HARD RULES (non-negotiable):
- The Z-Anatomy model is untouched: never modify data/raw, data/exported, or any raw GLB mesh name. Names returned to the viewer are always the exact raw names from the GLB catalog (suffixes .l / .r / .s / .g / .t included).
- Never hardcode a test prompt or a single example query into the code. Fix the general root cause with deterministic, data-driven logic.
- Add or extend unit tests (vitest) for every behaviour you change or add.
- Do not touch the shift/ workspace, scripts/, package.json or any lockfile. Do not install dependencies.
- Do not run git commit, git push, git tag or git reset: the shift runner commits after its own QA gates.
- Never print, read or write secrets, tokens or .env files.
- Finish with \`npm run typecheck && npm test && npm run build\` passing from the repository root.
`.trim();

export function layer1Prompt(): string {
  return `${COMMON_RULES}

TASK — Layer 1: real anatomical groups.
Extract Z-Anatomy's real hierarchy / collections from data/raw/Z-Anatomy.zip (Startup.blend; use headless Blender or a Python script if needed, reading data/raw/extracted/Z-Anatomy if it already exists) into a clean, deterministic group index. Raw GLB node names must stay 100% untouched: the index maps a group to the exact raw mesh names.
Put the generated, committed, readable knowledge JSON in data/knowledge/ (e.g. data/knowledge/groups.json) or apps/api/src/knowledge/ — never inside data/raw or data/exported. Include a small generator script and a loader with unit tests.
Include real groups such as: heart, brain, skull, liver, lungs, kidneys, rotator cuff, quadriceps, hamstrings, rib cage, spine, hand, foot, upper limb, lower limb, pelvis, cranial nerves, and every other meaningful collection the hierarchy offers. Group members must be validated against the names in data/exported/z-anatomy-raw.glb (use the existing catalog loader); report how many members could not be matched.
Do not wire the groups into the assistant yet (that is Layer 3); only produce the index, its loader and tests.`;
}

export function layer2Prompt(): string {
  return `${COMMON_RULES}

TASK — Layer 2: multilingual aliases, synonyms, fuzzy matching and laterality.
Build the alias layer from the TA2 terminology (TA2.csv or the equivalent data present in the repository / extracted Z-Anatomy data): English, Latin, Spanish, French and other languages available, mapping each alias to canonical structures / groups.
Add clinical and lay synonyms (kneecap, collarbone, windpipe, thigh bone, shoulder blade, breastbone, ...), typo-tolerant fuzzy matching (edit distance, trigram and/or phonetic such as soundex), and explicit left / right / both laterality parsing (remove "left" and "right" from STOP_WORDS in apps/api/src/assistant.ts and parse them as laterality instead; "both" / plural forms mean both sides).
Keep it deterministic, data-driven and unit-tested. Put generated knowledge data next to the Layer 1 index (data/knowledge/ or apps/api/src/knowledge/). Expose a pure resolver function; do not hand-edit the model's raw names.`;
}

export function layer3Prompt(): string {
  return `${COMMON_RULES}

TASK — Layer 3: resolver wiring.
Wire the Layer 1 group index and the Layer 2 aliases / fuzzy / laterality logic into apps/api/src/glbCatalog.ts and apps/api/src/assistant.ts so that a group request expands deterministically to ALL exact raw mesh names of that group, without the current 80-name candidate truncation wall (MAX_CANDIDATES). The model should still only ever copy raw names verbatim; resolved groups must be passed so that commands can carry every member name (commands allow up to 500 names; raise or chunk safely if a group is larger, keeping the response schema valid).
Requests such as "show the heart", "isolate the rotator cuff", "show the left lung", "show the kneecap", "show both clavicles", "muestra el cráneo" and typos like "show the femor" must resolve through the layers, not through special cases.
Keep the public HTTP contract (ChatResponse, command schema) backwards compatible, and add unit tests for the resolver and for the assistant prompt/candidate construction.`;
}

/** One SonarQube issue as `- <component>:<line|?> [<rule>] (<severity>): <message>`. */
export function formatSonarIssue(issue: SonarIssueDetail): string {
  return `- ${issue.component}:${issue.line ?? "?"} [${issue.rule}] (${issue.severity}): ${issue.message}`;
}

export function sonarFixPrompt(issues: readonly SonarIssueDetail[]): string {
  return `${COMMON_RULES}

TASK — fix every open SonarQube Cloud issue reported for the code you just pushed.
Open issues (component:line [rule] (severity): message):
${issues.map(formatSonarIssue).join("\n")}

Fix each issue cleanly at its root cause (unused variables / imports, cognitive complexity, duplicated string literals, nested ternaries, regex safety, error handling, security hotspots, ...). Do not weaken behaviour or tests, do not delete or skip tests, and never add NOSONAR comments or other suppressions. Keep every existing test passing and add tests where behaviour changes.`;
}

export function retryPrompt(original: string, failure: string): string {
  return `${original}

PREVIOUS ATTEMPT FAILED the QA gate. Fix exactly these problems, keep everything else, and re-run the checks:
${failure.slice(0, 6000)}`;
}

export function stressGenerationPrompt(args: {
  readonly category: StressCategory;
  readonly round: number;
  readonly previousQueries: readonly string[];
  readonly sampleNames: readonly string[];
}): string {
  const previous = args.previousQueries.slice(-120);
  return `You are a QA engineer stress-testing a natural-language anatomy command box for a 3D viewer (Z-Anatomy raw model).
Invent exactly 8 BRAND-NEW queries a student or clinician might type, all in the category "${args.category}" (round ${args.round}).
They must be different from every query in PREVIOUS_QUERIES and realistic (imperatives such as "show ...", "isolate ...", "focus ...", "fade everything except ...", or the same in another language).

For each query give the grading expectations, grounded in real Z-Anatomy raw names. Examples of real raw names (a random sample, not exhaustive): ${JSON.stringify(args.sampleNames)}

Answer with ONLY a JSON array, no prose, no code fences. Each element:
{"query": string, "expectedCommandTypes": string[], "expectedTermsAny": string[], "minMatches": number, "requiredLaterality": "l" | "r" | "both" | null}
- expectedCommandTypes: any of "focus","isolate","fade_others","show","hide". For "show X" use ["isolate","focus","show"]; for "isolate X" ["isolate","focus"]; for "fade everything except X" ["fade_others"].
- expectedTermsAny: 1-8 lower-case substrings; a returned raw name counts as relevant when it contains ANY of them. They must actually occur in real raw names.
- minMatches: how many distinct raw names a correct answer must contain at least (1 for a single structure, 2+ for groups / both sides).
- requiredLaterality: "l" / "r" when the query names one side, "both" when it asks for both sides, otherwise null.

PREVIOUS_QUERIES: ${JSON.stringify(previous)}`;
}

function failureLine(result: QueryResult): string {
  const names = result.returnedNames.slice(0, 6).join(", ");
  const unmatched = result.unmatchedNames.slice(0, 6).join(", ");
  return `- [${result.bucket}] "${result.query}" → ${result.reason}${names === "" ? "" : ` | returned: ${names}`}${unmatched === "" ? "" : ` | unmatched: ${unmatched}`}`;
}

export function fixerPrompt(args: {
  readonly cluster: string;
  readonly failures: readonly QueryResult[];
}): string {
  return `${COMMON_RULES}

TASK — fix a CLASS of failures in the anatomy command resolver (apps/api: glbCatalog.ts, assistant.ts, the knowledge layers).
Failure cluster: ${args.cluster}
Failing queries from the latest stress test (examples only; the fix must generalise to every query of this kind, and these exact strings must never appear in the code):
${args.failures.slice(0, 12).map(failureLine).join("\n")}

Find the general root cause (missing group / alias / synonym, laterality handling, fuzzy matching gap, candidate truncation, wrong command type, prompt construction, ...), fix it in the deterministic layers, and add unit tests that cover the whole class of inputs. A returned name must always be an exact raw name from the catalog.`;
}

/** The coarse failure class a result belongs to, used to cluster a round's bugs. */
export function clusterOf(result: QueryResult): string {
  const reason = result.reason.toLowerCase();
  if (reason.startsWith("model error")) return "model_or_evaluator_error";
  if (reason.includes("wrong laterality") || reason.includes("laterality:")) return "laterality";
  if (reason.includes("unmatched")) return "unmatched_names";
  if (reason.includes("no valid")) return "wrong_or_missing_command";
  if (reason.includes("precision")) return "over_broad_selection";
  return "missing_group_parts";
}
