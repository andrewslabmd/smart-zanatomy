import { describe, expect, it } from "vitest";
import { checkSonarCloudGate, parseSecretsScan, SONAR_PROJECT_KEY } from "./gates.js";
import { backoffDelayMs, buildSafeEnv, detectTransientError, ENV_ALLOWLIST, isSecretEnvName } from "./safety.js";
import { parseClaudeEnvelope, resolveClaudeBinary } from "./runner.js";
import { parseGeneratedQueries } from "./pipeline.js";
import { parseCli } from "./cli.js";

describe("buildSafeEnv", () => {
  const host = {
    HOME: "/Users/x",
    USER: "x",
    LOGNAME: "x",
    PATH: "/usr/bin",
    TMPDIR: "/tmp/x",
    LANG: "en_US.UTF-8",
    TERM: "xterm",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-secret",
    GITHUB_TOKEN: "ghp_secret",
    SONAR_TOKEN: "sonar-secret",
    NPM_TOKEN: "npm-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    SHELL: "/bin/zsh",
  };

  it("keeps only the allowlisted variables", () => {
    const env = buildSafeEnv(host);
    expect(Object.keys(env).sort()).toEqual([...ENV_ALLOWLIST].sort());
    expect(env.HOME).toBe("/Users/x");
  });

  it("never leaks any secret value", () => {
    const serialized = JSON.stringify(buildSafeEnv(host, { SONAR_TOKEN: "x", GITHUB_TOKEN: "y", CI: "1" }));
    for (const secret of ["sk-ant-secret", "sk-secret", "ghp_secret", "sonar-secret", "npm-secret", "aws-secret"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(buildSafeEnv(host, { CI: "1" }).CI).toBe("1");
    expect(buildSafeEnv(host, { SONAR_TOKEN: "x" }).SONAR_TOKEN).toBeUndefined();
  });

  it("skips unset or empty allowlisted variables", () => {
    expect(buildSafeEnv({ HOME: "", PATH: undefined })).toEqual({});
  });

  it("recognises secret-looking names", () => {
    for (const name of ["FOO_API_KEY", "gh_token", "SONAR_HOST", "OPENAI_ORG", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "DB_PASSWORD"]) {
      expect(isSecretEnvName(name)).toBe(true);
    }
    for (const name of ["HOME", "PATH", "CI", "LANG"]) expect(isSecretEnvName(name)).toBe(false);
  });
});

describe("detectTransientError", () => {
  it("classifies rate limits and quota errors", () => {
    expect(detectTransientError("Error: 429 Too Many Requests")).toMatchObject({ transient: true, kind: "rate_limit" });
    expect(detectTransientError("Claude AI usage limit reached")).toMatchObject({ transient: true, kind: "rate_limit" });
    expect(detectTransientError("API Error: overloaded_error")).toMatchObject({ transient: true, kind: "rate_limit" });
    expect(detectTransientError("You exceeded your current quota")).toMatchObject({ transient: true, kind: "rate_limit" });
  });

  it("classifies network blips as transient and real failures as not transient", () => {
    expect(detectTransientError("read ECONNRESET")).toMatchObject({ transient: true, kind: "transient" });
    expect(detectTransientError("fetch failed")).toMatchObject({ transient: true, kind: "transient" });
    expect(detectTransientError("TypeError: x is not a function")).toEqual({ transient: false });
    expect(detectTransientError("")).toEqual({ transient: false });
  });
});

describe("backoffDelayMs", () => {
  it("doubles per attempt and caps", () => {
    expect(backoffDelayMs(1, { baseMs: 1000, maxMs: 10_000 })).toBe(1000);
    expect(backoffDelayMs(2, { baseMs: 1000, maxMs: 10_000 })).toBe(2000);
    expect(backoffDelayMs(3, { baseMs: 1000, maxMs: 10_000 })).toBe(4000);
    expect(backoffDelayMs(10, { baseMs: 1000, maxMs: 10_000 })).toBe(10_000);
    expect(backoffDelayMs(0, { baseMs: 1000 })).toBe(1000);
  });
});

describe("parseSecretsScan", () => {
  it("counts findings, and never lets a failing unparseable scan pass", () => {
    expect(parseSecretsScan(JSON.stringify({ data: { outcome: "clean", findings: [] } }), 0)).toBe(0);
    expect(parseSecretsScan(JSON.stringify({ data: { findings: [{}, {}] } }), 1)).toBe(2);
    expect(parseSecretsScan("not json", 0)).toBe(0);
    expect(parseSecretsScan("not json", 2)).toBe(1);
    expect(parseSecretsScan(JSON.stringify({ data: { findings: [] } }), 3)).toBe(1);
  });
});

describe("checkSonarCloudGate", () => {
  function fakeFetch(routes: Record<string, unknown>): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = String(input);
      const key = Object.keys(routes).find((route) => url.includes(route));
      if (key === undefined) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(routes[key]), { status: 200 });
    }) as typeof fetch;
  }

  const tokenProvider = async (): Promise<string> => "super-secret-token";

  it("passes when the revision is analysed, the gate is OK and there are no issues", async () => {
    const result = await checkSonarCloudGate("abc", 1000, {
      tokenProvider,
      pollIntervalMs: 1,
      fetchImpl: fakeFetch({
        "project_analyses/search": { analyses: [{ revision: "abc" }] },
        "qualitygates/project_status": { projectStatus: { status: "OK" } },
        "issues/search": { total: 0 },
      }),
    });
    expect(result).toMatchObject({ ok: true, status: "OK", issues: 0, revision: "abc", issueDetails: [] });
  });

  it("returns up to 50 open issue details with the project key stripped from the component", async () => {
    const issues = Array.from({ length: 60 }, (_, index) => ({
      rule: "typescript:S1481",
      severity: "MINOR",
      component: `${SONAR_PROJECT_KEY}:apps/api/src/file${index}.ts`,
      ...(index === 1 ? {} : { line: index + 1 }),
      message: "Remove this unused variable.",
    }));
    const result = await checkSonarCloudGate("abc", 1000, {
      tokenProvider,
      pollIntervalMs: 1,
      fetchImpl: fakeFetch({
        "project_analyses/search": { analyses: [{ revision: "abc" }] },
        "qualitygates/project_status": { projectStatus: { status: "OK" } },
        "issues/search": { total: 60, issues },
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.issueDetails).toHaveLength(50);
    expect(result.issueDetails[0]).toEqual({
      rule: "typescript:S1481",
      severity: "MINOR",
      component: "apps/api/src/file0.ts",
      line: 1,
      message: "Remove this unused variable.",
    });
    expect(result.issueDetails[1]?.line).toBeNull();
    expect(JSON.stringify(result)).not.toContain("super-secret-token");
  });

  it("fails on open issues or a failing gate, and never echoes the token", async () => {
    const result = await checkSonarCloudGate("abc", 1000, {
      tokenProvider,
      pollIntervalMs: 1,
      fetchImpl: fakeFetch({
        "project_analyses/search": { analyses: [{ revision: "abc" }] },
        "qualitygates/project_status": { projectStatus: { status: "ERROR" } },
        "issues/search": { total: 3 },
      }),
    });
    expect(result).toMatchObject({ ok: false, status: "ERROR", issues: 3 });
    expect(JSON.stringify(result)).not.toContain("super-secret-token");
  });

  it("times out when the expected revision never shows up", async () => {
    const result = await checkSonarCloudGate("abc", 30, {
      tokenProvider,
      pollIntervalMs: 5,
      fetchImpl: fakeFetch({ "project_analyses/search": { analyses: [{ revision: "old" }] } }),
    });
    expect(result).toMatchObject({ ok: false, status: "TIMEOUT", revision: "old", issueDetails: [] });
  });

  it("reports a missing token without throwing", async () => {
    const result = await checkSonarCloudGate("abc", 10, {
      tokenProvider: async () => {
        throw new Error("no token");
      },
    });
    expect(result).toMatchObject({ ok: false, status: "NO_TOKEN", issueDetails: [] });
  });
});

describe("runner helpers", () => {
  it("parses the claude envelope and surfaces error envelopes", () => {
    expect(parseClaudeEnvelope(JSON.stringify({ result: "hello" }))).toBe("hello");
    expect(() => parseClaudeEnvelope(JSON.stringify({ is_error: true, result: "usage limit reached" }))).toThrow("usage limit reached");
    expect(() => parseClaudeEnvelope("nope")).toThrow("non-JSON");
  });

  it("resolves the first existing claude binary and throws when none exist", () => {
    expect(resolveClaudeBinary((path) => path === "/opt/homebrew/bin/claude")).toBe("/opt/homebrew/bin/claude");
    expect(() => resolveClaudeBinary(() => false)).toThrow("not found");
  });
});

describe("parseGeneratedQueries", () => {
  const names = ["Femur.l", "Femur.r", "Clavicle.l"];
  const raw = JSON.stringify([
    { query: "show the left femur", expectedCommandTypes: ["show"], expectedTermsAny: ["femur"], minMatches: 1, requiredLaterality: "l" },
    { query: "show the unicorn", expectedCommandTypes: ["show"], expectedTermsAny: ["unicorn"], minMatches: 1, requiredLaterality: null },
    { query: "Show the Left Femur", expectedCommandTypes: ["show"], expectedTermsAny: ["femur"], minMatches: 1 },
    { query: "show the clavicle", expectedCommandTypes: ["isolate"], expectedTermsAny: ["clavicle"], minMatches: 1 },
  ]);

  it("drops duplicates, unsatisfiable terms and already-used queries; tolerates fences", () => {
    const entries = parseGeneratedQueries(`\`\`\`json\n${raw}\n\`\`\``, 3, "joints_and_ligaments", ["show the clavicle"], names);
    expect(entries.map((entry) => entry.query)).toEqual(["show the left femur"]);
    expect(entries[0]).toMatchObject({ id: "r3-1", bucket: "joints_and_ligaments", requiredLaterality: "l" });
  });

  it("rejects non-JSON answers", () => {
    expect(() => parseGeneratedQueries("sorry", 1, "c", [], names)).toThrow();
  });
});

describe("parseCli", () => {
  const root = "/repo";

  it("applies defaults", () => {
    const { config } = parseCli([], root, new Date("2026-01-02T03:04:05Z"));
    expect(config).toMatchObject({ durationMinutes: 480, maxRounds: 50, minRoundIntervalSec: 60, resume: false, localOnly: false, repoRoot: root, runsDir: "/repo/runs" });
    expect(config.runId).toMatch(/^shift-20260102T030405-[0-9a-f]{4}$/);
  });

  it("parses every flag", () => {
    const options = parseCli(
      ["--run-id", "r1", "--duration-minutes", "5", "--max-rounds", "2", "--min-round-interval-sec", "0", "--resume", "--baseline-only", "--local-only", "--report-only", "--db-path", "/tmp/x/s.sqlite", "--simulate-crash-after-job", "step-0-baseline"],
      root,
    );
    expect(options.config).toMatchObject({ runId: "r1", durationMinutes: 5, maxRounds: 2, minRoundIntervalSec: 0, resume: true, baselineOnly: true, localOnly: true, simulateCrashAfterJob: "step-0-baseline", runsDir: "/tmp/x" });
    expect(options).toMatchObject({ reportOnly: true, dbPath: "/tmp/x/s.sqlite", help: false });
  });

  it("rejects bad input", () => {
    expect(() => parseCli(["--max-rounds", "0"], root)).toThrow("positive integer");
    expect(() => parseCli(["--run-id", "../etc"], root)).toThrow("--run-id");
    expect(() => parseCli(["--nope"], root)).toThrow();
    expect(parseCli(["--help"], root).help).toBe(true);
  });
});
