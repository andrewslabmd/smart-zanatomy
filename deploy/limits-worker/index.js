// Shared usage counter for the public Smart Z-Anatomy demo.
// POST { checks: [{ key, limit }] } with the shared secret; every key is incremented in one batch and the
// answer is { allowed: true } only when every counter is still within its limit.

const UPSERT = "INSERT INTO hits (key, n) VALUES (?1, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n";
const MAX_CHECKS = 4;
const MAX_KEY_LENGTH = 200;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function validChecks(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHECKS) return null;
  for (const check of value) {
    if (typeof check?.key !== "string" || check.key.length === 0 || check.key.length > MAX_KEY_LENGTH) return null;
    if (!Number.isInteger(check.limit) || check.limit < 0) return null;
  }
  return value;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return json({ error: "Not found" }, 404);
    if (!env.LIMITS_SECRET || request.headers.get("Authorization") !== `Bearer ${env.LIMITS_SECRET}`) {
      return json({ error: "Unauthorized" }, 401);
    }
    const body = await request.json().catch(() => null);
    const checks = validChecks(body?.checks);
    if (checks === null) return json({ error: "Invalid checks" }, 400);

    const results = await env.DB.batch(checks.map((check) => env.DB.prepare(UPSERT).bind(check.key)));
    const allowed = results.every((result, index) => Number(result.results?.[0]?.n ?? Infinity) <= checks[index].limit);
    return json({ allowed });
  },
};
