import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createRemoteRateLimiter, visitorKey } from "./remoteLimiter.js";

function fakeRequest(ip: string): http.IncomingMessage {
  return { headers: { "x-forwarded-for": `${ip}, 10.0.0.1` }, socket: {} } as unknown as http.IncomingMessage;
}

const LIMITS = { chat: { perVisitor: 40, perDay: 500 }, voice: { perVisitor: 3, perDay: 40 } };

describe("visitorKey", () => {
  it("hashes the first forwarded address and never returns the raw IP", () => {
    const key = visitorKey(fakeRequest("203.0.113.7"));
    expect(key).toHaveLength(16);
    expect(key).not.toContain("203");
    expect(visitorKey(fakeRequest("203.0.113.7"))).toBe(key);
    expect(visitorKey(fakeRequest("203.0.113.8"))).not.toBe(key);
  });
});

describe("createRemoteRateLimiter", () => {
  it("checks a per-visitor and a per-day counter for the route", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify({ allowed: true }))));
    const limiter = createRemoteRateLimiter({
      url: "https://limits.example/hit",
      secret: "s",
      limits: LIMITS,
      fetchImpl,
      now: () => new Date("2026-12-23T18:00:00Z"),
    });

    await expect(limiter("voice", fakeRequest("203.0.113.7"))).resolves.toBe(true);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { checks: { key: string; limit: number }[] };
    expect(body.checks[0]?.key).toMatch(/^voice:2026-12-23:visitor:[0-9a-f]{16}$/);
    expect(body.checks[0]?.limit).toBe(3);
    expect(body.checks[1]).toEqual({ key: "voice:2026-12-23:all", limit: 40 });
  });

  it("denies when the counter says so and throws when it is unreachable", async () => {
    const denied = createRemoteRateLimiter({
      url: "u",
      secret: "s",
      limits: LIMITS,
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ allowed: false }))),
    });
    await expect(denied("chat", fakeRequest("1.1.1.1"))).resolves.toBe(false);

    const broken = createRemoteRateLimiter({
      url: "u",
      secret: "s",
      limits: LIMITS,
      fetchImpl: () => Promise.resolve(new Response("nope", { status: 500 })),
    });
    await expect(broken("chat", fakeRequest("1.1.1.1"))).rejects.toThrow("500");
  });
});
