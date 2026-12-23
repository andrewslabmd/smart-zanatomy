import { createHash } from "node:crypto";
import type http from "node:http";
import type { LimitedRoute, RateLimiter } from "./server.js";

export interface RouteLimits {
  /** Requests one visitor may make per UTC day. */
  perVisitor: number;
  /** Requests everyone together may make per UTC day. */
  perDay: number;
}

export interface RemoteLimiterOptions {
  /** URL of the counter service (`POST` with `{ checks: [{ key, limit }] }`, answers `{ allowed }`). */
  url: string;
  secret: string;
  limits: Record<LimitedRoute, RouteLimits>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/** The visitor's address as the hosting proxy reports it, hashed so no raw IP is stored. */
export function visitorKey(req: http.IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  const ip = first || req.socket?.remoteAddress || "unknown";
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

/** Counts each request against a per-visitor and a whole-day limit kept by a shared counter service. */
export function createRemoteRateLimiter(options: RemoteLimiterOptions): RateLimiter {
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());

  return async (route, req) => {
    const day = now().toISOString().slice(0, 10);
    const limits = options.limits[route];
    const response = await doFetch(options.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        checks: [
          { key: `${route}:${day}:visitor:${visitorKey(req)}`, limit: limits.perVisitor },
          { key: `${route}:${day}:all`, limit: limits.perDay },
        ],
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Usage counter failed (HTTP ${response.status})`);
    const body = (await response.json()) as { allowed?: unknown };
    return body.allowed === true;
  };
}
