import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractTerms, parseClaudeEnvelope, type ClaudeRunner } from "./assistant.js";
import { makeTempDir, writeFixtureGlb } from "./__fixtures__/buildGlb.js";
import { loadCatalog } from "./glbCatalog.js";
import { createAppServer } from "./server.js";
import type http from "node:http";

const root = makeTempDir();
const exportedDir = path.join(root, "exported");
mkdirSync(exportedDir);
const modelPath = writeFixtureGlb(exportedDir);

const prompts: string[] = [];
let nextAnswer = JSON.stringify({
  reply: "The femur is the thigh bone.",
  commands: [{ type: "isolate", names: ["Femur.l", "Femur.invented"] }],
});
const runner: ClaudeRunner = (prompt) => {
  prompts.push(prompt);
  return Promise.resolve(nextAnswer);
};

let server: http.Server;
let base = "";
let emptyServer: http.Server;
let emptyBase = "";

function listen(instance: http.Server): Promise<string> {
  return new Promise((resolve) => {
    instance.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(instance.address() as AddressInfo).port}`);
    });
  });
}

function close(instance: http.Server): Promise<void> {
  return new Promise((resolve) => {
    instance.close(() => resolve());
  });
}

beforeAll(async () => {
  server = createAppServer({ catalog: await loadCatalog(modelPath), exportedDir, modelPath, runner });
  base = await listen(server);

  const missingPath = path.join(root, "missing", "z-anatomy-raw.glb");
  emptyServer = createAppServer({
    catalog: await loadCatalog(missingPath),
    exportedDir: path.join(root, "missing"),
    modelPath: missingPath,
    runner,
  });
  emptyBase = await listen(emptyServer);
});

afterAll(async () => {
  await Promise.all([close(server), close(emptyServer)]);
  rmSync(root, { recursive: true, force: true });
});

function postChat(body: unknown, url = base): Promise<Response> {
  return fetch(`${url}/api/assistant/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("GET /api/health", () => {
  it("reports the model, version and raw mesh node count", async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { ok: boolean; modelPresent: boolean; meshNodeCount: number; modelVersion: string | null };
    expect(body.ok).toBe(true);
    expect(body.modelPresent).toBe(true);
    expect(body.meshNodeCount).toBe(4);
    expect(body.modelVersion).toMatch(/^\d+-\d+$/);
  });

  it("works without a model file (CI)", async () => {
    const res = await fetch(`${emptyBase}/api/health`);
    expect(await res.json()).toEqual({ ok: true, modelPresent: false, meshNodeCount: 0, modelVersion: null });
  });
});

describe("GET /api/scene/catalog", () => {
  it("lists exact raw names with case-insensitive substring search", async () => {
    const res = await fetch(`${base}/api/scene/catalog?q=BONE`);
    const body = (await res.json()) as { total: number; items: { name: string; meshIndex: number; parentName: string | null }[] };
    expect(body.total).toBe(2);
    expect(body.items.map((i) => i.name)).toEqual(["Frontal bone.s", "Skull bone (raw).s"]);
    expect(body.items[0]).toEqual({ name: "Frontal bone.s", meshIndex: 2, parentName: "Skull bone (raw).s" });
  });

  it("honours limit and rejects an invalid limit", async () => {
    const limited = (await (await fetch(`${base}/api/scene/catalog?limit=1`)).json()) as { total: number; items: unknown[] };
    expect(limited.total).toBe(4);
    expect(limited.items).toHaveLength(1);
    expect((await fetch(`${base}/api/scene/catalog?limit=abc`)).status).toBe(400);
  });
});

describe("/api/model/z-anatomy-raw.glb", () => {
  it("streams the GLB with the required headers (GET and HEAD)", async () => {
    const get = await fetch(`${base}/api/model/z-anatomy-raw.glb`);
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("model/gltf-binary");
    expect(get.headers.get("cache-control")).toBe("no-cache");
    const etag = get.headers.get("etag");
    expect(etag).toMatch(/^W\/"\d+-\d+"$/);
    const bytes = new Uint8Array(await get.arrayBuffer());
    expect(Number(get.headers.get("content-length"))).toBe(bytes.length);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("glTF");

    const notModified = await fetch(`${base}/api/model/z-anatomy-raw.glb`, {
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(notModified.status).toBe(304);

    const head = await fetch(`${base}/api/model/z-anatomy-raw.glb`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
  });

  it("returns 404 JSON when the model is missing", async () => {
    const res = await fetch(`${emptyBase}/api/model/z-anatomy-raw.glb`);
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty("error");
  });

  it("refuses a model path that resolves outside the exported directory", async () => {
    const outside = path.join(root, "outside.glb");
    writeFileSync(outside, "secret");
    const linkDir = path.join(root, "linked");
    mkdirSync(linkDir);
    const link = path.join(linkDir, "z-anatomy-raw.glb");
    symlinkSync(outside, link);
    const guarded = createAppServer({ catalog: await loadCatalog(modelPath), exportedDir: linkDir, modelPath: link, runner });
    const url = await listen(guarded);
    try {
      expect((await fetch(`${url}/api/model/z-anatomy-raw.glb`)).status).toBe(404);
    } finally {
      await close(guarded);
    }
  });
});

describe("POST /api/assistant/chat", () => {
  it("rejects invalid input without calling the model", async () => {
    const before = prompts.length;
    expect((await postChat({})).status).toBe(400);
    expect((await postChat({ message: "" })).status).toBe(400);
    expect((await postChat({ message: "hi", history: [{ role: "bot", content: "x" }] })).status).toBe(400);
    expect((await postChat("not json")).status).toBe(400);
    expect(prompts.length).toBe(before);
  });

  it("returns validated commands and flags unmatched raw names", async () => {
    const res = await postChat({ message: "Isolate the femur", sceneState: { selectedNames: ["Heart.t"] } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reply: "The femur is the thigh bone.",
      commands: [{ type: "isolate", names: ["Femur.l"] }],
      matchedRawNames: ["Femur.l"],
      unmatchedNames: ["Femur.invented"],
    });
    const prompt = prompts.at(-1) ?? "";
    expect(prompt).toContain('"Femur.l"');
    expect(prompt).toContain('"Heart.t"');
    expect(prompt).toContain("USER: Isolate the femur");
  });

  it("accepts a JSON answer wrapped in a code fence", async () => {
    nextAnswer = '```json\n{"reply":"ok","commands":[{"type":"show_all"}]}\n```';
    const res = await postChat({ message: "show everything again" });
    expect(await res.json()).toMatchObject({ reply: "ok", commands: [{ type: "show_all" }] });
  });

  it("returns 502 with a clear error when the model answer is invalid", async () => {
    nextAnswer = "I cannot help with that";
    const res = await postChat({ message: "femur please" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ reply: "", commands: [], modelError: expect.any(String) });
  });

  it("returns 502 when the CLI fails", async () => {
    const failing = createAppServer({
      catalog: await loadCatalog(modelPath),
      exportedDir,
      modelPath,
      runner: () => Promise.reject(new Error("claude CLI not found on PATH")),
    });
    const url = await listen(failing);
    try {
      const res = await postChat({ message: "femur" }, url);
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ modelError: "claude CLI not found on PATH" });
    } finally {
      await close(failing);
    }
  });
});

describe("routing", () => {
  it("returns 404 and 405 JSON errors", async () => {
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/health`, { method: "POST" })).status).toBe(405);
  });
});

describe("assistant helpers", () => {
  it("extracts de-duplicated meaningful terms", () => {
    expect(extractTerms("Isolate the femur, the FEMUR and the heart!")).toEqual(["femur", "heart"]);
    expect(extractTerms("show bones")).toEqual(["bones", "bone"]);
  });

  it("unwraps the claude JSON envelope and surfaces CLI errors", () => {
    expect(parseClaudeEnvelope(JSON.stringify({ type: "result", is_error: false, result: "hello" }))).toBe("hello");
    expect(() => parseClaudeEnvelope(JSON.stringify({ is_error: true, result: "boom" }))).toThrow("boom");
    expect(() => parseClaudeEnvelope("nope")).toThrow();
  });
});
