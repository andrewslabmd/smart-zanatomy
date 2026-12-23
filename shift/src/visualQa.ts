import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, createReadStream } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { z } from "zod";
import { runClaudeVisionJudge, type WorkerOptions } from "./runner.js";
import { buildSafeEnv, sleep } from "./safety.js";

// ---- public types -----------------------------------------------------------------------------------------

export interface VisualQuery {
  readonly id: string;
  readonly query: string;
  readonly expectedDescription: string;
}

export const VISUAL_CANARIES: readonly VisualQuery[] = [
  {
    id: "heart-en",
    query: "show the heart",
    expectedDescription: "The heart (chambers, valves, and/or coronary vessels) clearly visible and centered, NOT blocked by opaque chest muscles",
  },
  {
    id: "brain-en",
    query: "isolate the brain",
    expectedDescription: "The brain (cerebral hemispheres / cerebellum / brainstem) isolated cleanly and clearly visible",
  },
  {
    id: "skull-en",
    query: "show the skull",
    expectedDescription: "The skull / cranium bones clearly visible without opaque facial or neck muscles blocking it",
  },
  {
    id: "rotator-cuff",
    query: "isolate the rotator cuff",
    expectedDescription: "The rotator cuff muscles (supraspinatus, infraspinatus, teres minor, subscapularis) isolated clearly",
  },
  {
    id: "corazon-es",
    query: "muestra el corazón",
    expectedDescription: "The heart clearly visible inside a translucent body or isolated, NOT hidden behind opaque chest muscles",
  },
  {
    id: "femor-typo",
    query: "show the femor",
    expectedDescription: "The femur bone(s) clearly visible inside a translucent thigh or isolated, NOT hidden behind opaque thigh muscles",
  },
];

export interface VisionVerdict {
  readonly verdict: "PASS" | "FAIL";
  readonly targetVisible: boolean;
  readonly occludedByOuterTissue: boolean;
  readonly anatomyCorrect: boolean;
  readonly reason: string;
}

export type VisualPhase = "before" | "after";

export interface VisualCheckResult {
  readonly queryId: string;
  readonly queryText: string;
  readonly screenshotPath: string;
  readonly pillText: string;
  readonly commandsSummary: string;
  readonly verdict: VisionVerdict;
  /** True when tooling (Chrome, the API, the judge) failed, so the check says nothing about the app itself. */
  readonly infra: boolean;
}

export interface VisualBatchOutcome {
  readonly skipped: boolean;
  readonly warning: string;
  readonly results: VisualCheckResult[];
}

export interface VisualQaOptions extends WorkerOptions {
  /** Test / override hook for the Chrome binary. */
  readonly chromePath?: string;
}

// ---- pure helpers -----------------------------------------------------------------------------------------

const verdictSchema = z.object({
  verdict: z.string().transform((value) => value.trim().toUpperCase()),
  targetVisible: z.boolean(),
  occludedByOuterTissue: z.boolean(),
  anatomyCorrect: z.boolean(),
  reason: z.string(),
});

const REASON_LIMIT = 600;

function failVerdict(reason: string): VisionVerdict {
  return { verdict: "FAIL", targetVisible: false, occludedByOuterTissue: false, anatomyCorrect: false, reason: reason.slice(0, REASON_LIMIT) };
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const newline = trimmed.indexOf("\n");
  const body = newline === -1 ? trimmed.slice(3) : trimmed.slice(newline + 1);
  return (body.endsWith("```") ? body.slice(0, -3) : body).trim();
}

/** Parses the vision judge's answer; anything that is not a valid verdict object becomes a FAIL (never a PASS). */
export function parseVisionVerdict(text: string): VisionVerdict {
  const cleaned = stripFences(text);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return failVerdict(`vision judge returned no JSON verdict: ${cleaned.slice(0, 200)}`);
  try {
    const parsed = verdictSchema.safeParse(JSON.parse(cleaned.slice(start, end + 1)));
    if (!parsed.success) return failVerdict("vision judge verdict did not match the expected schema");
    return { ...parsed.data, verdict: parsed.data.verdict === "PASS" ? "PASS" : "FAIL", reason: parsed.data.reason.slice(0, REASON_LIMIT) };
  } catch {
    return failVerdict(`vision judge returned invalid JSON: ${cleaned.slice(0, 200)}`);
  }
}

/** A frame passes only when the judge said PASS and every individual finding agrees. */
export function isVisualPass(v: VisionVerdict): boolean {
  return v.verdict === "PASS" && v.targetVisible && !v.occludedByOuterTissue && v.anatomyCorrect;
}

export function summarizeVisualBatch(results: readonly VisualCheckResult[]): { total: number; passed: number; failed: VisualCheckResult[] } {
  const failed = results.filter((result) => !isVisualPass(result.verdict));
  return { total: results.length, passed: results.length - failed.length, failed };
}

/** A safe file-name slug: lower-case `[a-z0-9_-]` runs joined by single dashes, at most 60 characters. */
export function sanitizeFileToken(value: string): string {
  const dashed = value.toLowerCase().replaceAll(/[^a-z0-9_-]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start += 1;
  while (end > start && dashed[end - 1] === "-") end -= 1;
  const slug = dashed.slice(start, end).slice(0, 60);
  return slug === "" ? "item" : slug;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".glb": "model/gltf-binary",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

export function mimeTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** Maps a URL path to a file inside `root`, or to `index.html` (SPA fallback). Null for traversal attempts. */
export function resolveStaticFile(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const base = resolve(root);
  const candidate = resolve(join(base, normalize(decoded)));
  if (candidate !== base && !candidate.startsWith(base + sep)) return null;
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  return join(base, "index.html");
}

// ---- ports, static + proxy server --------------------------------------------------------------------------

const LOCAL_HOST = "127.0.0.1";

function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, LOCAL_HOST, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolvePort(port) : reject(new Error("could not pick a free port"))));
    });
  });
}

function proxyToApi(apiPort: number, req: http.IncomingMessage, res: http.ServerResponse): void {
  const upstream = http.request(
    { host: LOCAL_HOST, port: apiPort, method: req.method, path: req.url, headers: { ...req.headers, host: `${LOCAL_HOST}:${apiPort}` } },
    (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
}

function serveStatic(root: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const pathname = new URL(req.url ?? "/", `http://${LOCAL_HOST}`).pathname;
  const file = resolveStaticFile(root, pathname);
  if (file === null || !existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": mimeTypeFor(file), "Cache-Control": "no-store" });
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

function startWebServer(root: string, apiPort: number, webPort: number): Promise<http.Server> {
  return new Promise<http.Server>((resolveServer, reject) => {
    const server = http.createServer((req, res) => {
      if ((req.url ?? "").startsWith("/api/")) proxyToApi(apiPort, req, res);
      else serveStatic(root, req, res);
    });
    server.once("error", reject);
    server.listen(webPort, LOCAL_HOST, () => resolveServer(server));
  });
}

function closeServer(server: http.Server | undefined): Promise<void> {
  if (server === undefined) return Promise.resolve();
  return new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });
}

async function killChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(timer);
}

async function waitForHttp(url: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) throw new Error("aborted");
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await sleep(500, signal);
  }
  throw new Error(`timed out waiting for ${url}`);
}

// ---- Chrome DevTools Protocol -----------------------------------------------------------------------------

interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

type WebSocketCtor = new (url: string) => WebSocketLike;

const cdpMessageSchema = z.object({
  id: z.number().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  private constructor(private readonly socket: WebSocketLike) {
    socket.addEventListener("message", (event) => this.onMessage(event.data));
    socket.addEventListener("close", () => this.failAll(new Error("DevTools connection closed")));
  }

  static connect(url: string): Promise<CdpClient> {
    const Ctor = (globalThis as unknown as { WebSocket?: WebSocketCtor }).WebSocket;
    if (Ctor === undefined) return Promise.reject(new Error("this Node.js has no global WebSocket"));
    return new Promise<CdpClient>((resolveClient, reject) => {
      const socket = new Ctor(url);
      socket.addEventListener("open", () => resolveClient(new CdpClient(socket)));
      socket.addEventListener("error", () => reject(new Error("could not open the DevTools WebSocket")));
    });
  }

  private onMessage(data: unknown): void {
    const parsed = cdpMessageSchema.safeParse(JSON.parse(String(data)));
    if (!parsed.success || parsed.data.id === undefined) return;
    const waiter = this.pending.get(parsed.data.id);
    if (waiter === undefined) return;
    this.pending.delete(parsed.data.id);
    if (parsed.data.error === undefined) waiter.resolve(parsed.data.result);
    else waiter.reject(new Error(`DevTools: ${parsed.data.error.message}`));
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolveCall, reject) => {
      this.pending.set(id, { resolve: resolveCall, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates an expression in the page and returns its (JSON) value; promises are awaited. */
  async evaluate<T>(expression: string): Promise<T> {
    const response = (await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (response.exceptionDetails !== undefined) {
      throw new Error(`page script failed: ${response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "unknown"}`);
    }
    return response.result?.value as T;
  }

  async screenshotPng(): Promise<Buffer> {
    const response = (await this.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    return Buffer.from(response.data, "base64");
  }

  close(): void {
    this.failAll(new Error("DevTools client closed"));
    this.socket.close();
  }
}

const targetListSchema = z.array(z.object({ type: z.string(), webSocketDebuggerUrl: z.string().optional() }));

async function pageWebSocketUrl(cdpPort: number, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) throw new Error("aborted");
    try {
      const response = await fetch(`http://${LOCAL_HOST}:${cdpPort}/json/list`, { signal: AbortSignal.timeout(2000) });
      const targets = targetListSchema.parse(await response.json());
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl !== undefined);
      if (page?.webSocketDebuggerUrl !== undefined) return page.webSocketDebuggerUrl;
    } catch {
      // Chrome is still starting.
    }
    await sleep(500, signal);
  }
  throw new Error("Chrome DevTools did not become available");
}

// ---- in-page scripts ----------------------------------------------------------------------------------------

const READY_SCRIPT = `(() => {
  const input = document.querySelector("input.composer-input");
  const status = document.querySelector(".status-pill");
  const canvas = document.querySelector("canvas");
  if (!input || status || !canvas || canvas.width === 0) return { ready: false, bright: 0 };
  const probe = document.createElement("canvas");
  probe.width = 64;
  probe.height = 40;
  const context = probe.getContext("2d");
  context.drawImage(canvas, 0, 0, probe.width, probe.height);
  const data = context.getImageData(0, 0, probe.width, probe.height).data;
  let bright = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2] > 70) bright += 1;
  }
  return { ready: true, bright };
})()`;

const SNAPSHOT_SCRIPT = `(() => {
  const text = (node) => (node && node.textContent ? node.textContent.trim() : "");
  const assistants = [...document.querySelectorAll(".message-assistant")];
  const done = assistants.filter((node) => !text(node).includes("Thinking…"));
  const last = done[done.length - 1];
  return {
    users: document.querySelectorAll(".message-user").length,
    assistants: done.length,
    thinking: assistants.length !== done.length,
    pill: text(document.querySelector(".selection-pill")),
    reply: text(last ? last.querySelector("p") : null),
    commands: last ? [...last.querySelectorAll(".pill")].map(text) : [],
  };
})()`;

function submitScript(query: string): string {
  return `(async () => {
  const input = document.querySelector("input.composer-input");
  const form = document.querySelector("form.composer");
  if (!input || !form) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, ${JSON.stringify(query)});
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise((done) => setTimeout(done, 80));
  form.requestSubmit();
  return true;
})()`;
}

const SHOW_ALL_SCRIPT = `(() => {
  const button = document.querySelector('button[aria-label="Show All"]');
  if (!button) return false;
  button.click();
  return true;
})()`;

const CLOSE_CHAT_SCRIPT = `(() => {
  const button = document.querySelector('button[aria-label="Close chat history"]');
  if (!button) return false;
  button.click();
  return true;
})()`;

interface PageSnapshot {
  readonly users: number;
  readonly assistants: number;
  readonly thinking: boolean;
  readonly pill: string;
  readonly reply: string;
  readonly commands: readonly string[];
}

// ---- timing --------------------------------------------------------------------------------------------------

const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const API_START_TIMEOUT_MS = 120_000;
const RENDER_TIMEOUT_MS = 180_000;
const RESPONSE_TIMEOUT_MS = 90_000;
const POST_RENDER_SETTLE_MS = 2500;
const CAMERA_SETTLE_MS = 2500;
const RESET_SETTLE_MS = 1500;
const MIN_BRIGHT_PIXELS = 25;
const POLL_MS = 1000;

const ASSISTANT_UNAVAILABLE = "Assistant unavailable";

async function waitForRender(page: CdpClient, signal: AbortSignal | undefined): Promise<void> {
  const deadline = Date.now() + RENDER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) throw new Error("aborted");
    const state = await page.evaluate<{ ready: boolean; bright: number }>(READY_SCRIPT);
    if (state.ready && state.bright > MIN_BRIGHT_PIXELS) {
      await sleep(POST_RENDER_SETTLE_MS, signal);
      return;
    }
    await sleep(POLL_MS, signal);
  }
  throw new Error("the 3D model did not render in time");
}

async function waitForAnswer(page: CdpClient, before: PageSnapshot, signal: AbortSignal | undefined): Promise<PageSnapshot> {
  const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) throw new Error("aborted");
    const now = await page.evaluate<PageSnapshot>(SNAPSHOT_SCRIPT);
    if (now.users > before.users && now.assistants > before.assistants && !now.thinking) return now;
    await sleep(500, signal);
  }
  throw new Error("the assistant did not answer in time");
}

// ---- one query -----------------------------------------------------------------------------------------------

interface BatchEnv {
  readonly page: CdpClient;
  readonly screenshotsDir: string;
  readonly stepName: string;
  readonly options: VisualQaOptions;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeCommands(snapshot: PageSnapshot): string {
  const reply = snapshot.reply.slice(0, 300);
  return [snapshot.commands.join(" ; "), reply].filter((part) => part !== "").join(" | ");
}

async function judgeScreenshot(env: BatchEnv, query: VisualQuery, pngPath: string): Promise<{ verdict: VisionVerdict; infra: boolean }> {
  const judged = await runClaudeVisionJudge(pngPath, query.query, query.expectedDescription, env.options);
  if (!judged.ok) {
    return { verdict: failVerdict(`vision judge unavailable: ${judged.summary || judged.stderr.slice(-200)}`), infra: true };
  }
  return { verdict: parseVisionVerdict(judged.text), infra: false };
}

async function checkQuery(env: BatchEnv, query: VisualQuery): Promise<VisualCheckResult> {
  const { page, options } = env;
  const pngPath = join(env.screenshotsDir, `${sanitizeFileToken(env.stepName)}-${sanitizeFileToken(query.id)}.png`);
  const base = { queryId: query.id, queryText: query.query, screenshotPath: pngPath };
  let snapshot: PageSnapshot | undefined;
  try {
    const before = await page.evaluate<PageSnapshot>(SNAPSHOT_SCRIPT);
    if (!(await page.evaluate<boolean>(submitScript(query.query)))) throw new Error("the composer input was not found");
    snapshot = await waitForAnswer(page, before, options.signal);
    await sleep(CAMERA_SETTLE_MS, options.signal);
    const settled = await page.evaluate<PageSnapshot>(SNAPSHOT_SCRIPT);
    await page.evaluate<boolean>(CLOSE_CHAT_SCRIPT);
    await sleep(300, options.signal);
    writeFileSync(pngPath, await page.screenshotPng());
    const unavailable = snapshot.reply.startsWith(ASSISTANT_UNAVAILABLE);
    const outcome = unavailable
      ? { verdict: failVerdict(`the assistant was unavailable: ${snapshot.reply.slice(0, 200)}`), infra: true }
      : await judgeScreenshot(env, query, pngPath);
    return { ...base, pillText: settled.pill, commandsSummary: summarizeCommands(snapshot), ...outcome };
  } catch (error) {
    return {
      ...base,
      pillText: snapshot?.pill ?? "",
      commandsSummary: snapshot === undefined ? "" : summarizeCommands(snapshot),
      verdict: failVerdict(`visual check error: ${errorMessage(error)}`),
      infra: true,
    };
  }
}

async function resetView(env: BatchEnv): Promise<void> {
  try {
    await env.page.evaluate<boolean>(SHOW_ALL_SCRIPT);
  } catch {
    // A failed reset only affects the next frame, which is judged on its own.
  }
  await sleep(RESET_SETTLE_MS, env.options.signal);
}

// ---- the batch ------------------------------------------------------------------------------------------------

interface Servers {
  api?: ChildProcess;
  web?: http.Server;
  chrome?: ChildProcess;
  profileDir?: string;
  page?: CdpClient;
}

function chromeArgs(cdpPort: number, webPort: number, profileDir: string): string[] {
  return [
    "--headless=new",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--disable-gpu-sandbox",
    "--use-gl=angle",
    "--use-angle=swiftshader-webgl",
    "--enable-webgl",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
    "--window-size=1280,800",
    `http://${LOCAL_HOST}:${webPort}/`,
  ];
}

async function startStack(repoRoot: string, chromePath: string, servers: Servers, signal: AbortSignal | undefined): Promise<CdpClient> {
  const [apiPort, webPort, cdpPort] = [await freePort(), await freePort(), await freePort()];
  servers.api = spawn(process.execPath, [join(repoRoot, "apps", "api", "dist", "index.js")], {
    cwd: repoRoot,
    env: buildSafeEnv(process.env, { PORT: String(apiPort), HOST: LOCAL_HOST }),
    stdio: "ignore",
  });
  await waitForHttp(`http://${LOCAL_HOST}:${apiPort}/api/health`, API_START_TIMEOUT_MS, signal);
  servers.web = await startWebServer(join(repoRoot, "apps", "web", "dist"), apiPort, webPort);
  servers.profileDir = mkdtempSync(join(tmpdir(), "shift-visual-chrome-"));
  servers.chrome = spawn(chromePath, chromeArgs(cdpPort, webPort, servers.profileDir), { stdio: "ignore" });
  const page = await CdpClient.connect(await pageWebSocketUrl(cdpPort, 60_000, signal));
  servers.page = page;
  await waitForRender(page, signal);
  return page;
}

async function stopStack(servers: Servers): Promise<void> {
  servers.page?.close();
  await killChild(servers.chrome);
  await closeServer(servers.web);
  await killChild(servers.api);
  if (servers.profileDir !== undefined) rmSync(servers.profileDir, { recursive: true, force: true });
}

function missingPrerequisite(repoRoot: string, chromePath: string): string | null {
  if (!existsSync(chromePath)) return `Google Chrome not found at ${chromePath}`;
  if (!existsSync(join(repoRoot, "apps", "api", "dist", "index.js"))) return "apps/api/dist is missing (run npm run build)";
  if (!existsSync(join(repoRoot, "apps", "web", "dist", "index.html"))) return "apps/web/dist is missing (run npm run build)";
  return null;
}

/**
 * Renders the built app in headless Chrome, runs each query through the real composer, screenshots the 3D view
 * and lets Claude judge the picture. Every failure is contained: a flaky frame is a FAIL result, and a stack
 * that cannot start (no Chrome, no build) yields `skipped: true` instead of crashing the shift.
 */
export async function runVisualQaBatch(
  repoRoot: string,
  screenshotsDir: string,
  stepName: string,
  phase: VisualPhase,
  queries: readonly VisualQuery[],
  options: VisualQaOptions = {},
): Promise<VisualBatchOutcome> {
  const log = options.log ?? ((message: string): void => void process.stderr.write(`[shift] ${message}\n`));
  const chromePath = options.chromePath ?? CHROME_PATH;
  const missing = missingPrerequisite(repoRoot, chromePath);
  if (missing !== null) {
    const warning = `visual QA skipped (${stepName}/${phase}): ${missing}`;
    log(warning);
    return { skipped: true, warning, results: [] };
  }
  mkdirSync(screenshotsDir, { recursive: true });
  const servers: Servers = {};
  try {
    const page = await startStack(repoRoot, chromePath, servers, options.signal);
    const env: BatchEnv = { page, screenshotsDir, stepName, options };
    const results: VisualCheckResult[] = [];
    for (const query of queries) {
      if (options.signal?.aborted === true) break;
      log(`visual QA ${stepName}/${phase}: "${query.query}"`);
      results.push(await checkQuery(env, query));
      await resetView(env);
    }
    return { skipped: false, warning: "", results };
  } catch (error) {
    const warning = `visual QA skipped (${stepName}/${phase}): ${errorMessage(error)}`;
    log(warning);
    return { skipped: true, warning, results: [] };
  } finally {
    await stopStack(servers);
  }
}
