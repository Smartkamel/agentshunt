import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  computeContextDiff,
  reconcileCacheDiagnosisWithUsage
} from "./context-diff.js";
import {
  formatProviderBlockResponse,
  RuntimeFirewall
} from "./firewall.js";
import { calculateCost } from "./pricing.js";
import {
  normalizeRequest,
  parseNonStreamingResponse,
  ProviderStreamAccumulator,
  resolveRoute,
  shortHash,
  type UpstreamConfig
} from "./providers.js";
import { SessionStore } from "./store.js";
import type {
  FirewallConfig,
  PendingTurn,
  RedactionEvent,
  ShuntEvent,
  ShuntStateSnapshot,
  TurnRecord
} from "./types.js";
import { SecretVault } from "./vault.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ProxyServerOptions {
  port?: number;
  host?: string;
  cwd?: string;
  dataDir?: string;
  persistSessions?: boolean;
  loadEnv?: boolean;
  envFiles?: string[];
  upstreams?: Partial<UpstreamConfig>;
  firewall?: Partial<FirewallConfig>;
  uiDistDir?: string;
  sessionLabel?: string;
  onDemoTrigger?: (proxyBaseUrl: string) => Promise<void>;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
  "x-shunt-upstream"
]);

export class AgentShuntServer {
  readonly vault: SecretVault;
  readonly firewall: RuntimeFirewall;
  readonly store: SessionStore;
  readonly upstreams: UpstreamConfig;

  private readonly host: string;
  private requestedPort: number;
  private actualPort: number;
  private readonly uiDistDir: string;
  private readonly onDemoTrigger?: (proxyBaseUrl: string) => Promise<void>;
  private server: http.Server | null = null;
  private readonly sseClients = new Set<http.ServerResponse>();
  private demoRunning = false;

  constructor(options?: ProxyServerOptions) {
    this.host = options?.host ?? "127.0.0.1";
    this.requestedPort = options?.port ?? 4040;
    this.actualPort = this.requestedPort;
    this.onDemoTrigger = options?.onDemoTrigger;

    this.upstreams = {
      anthropic: (
        options?.upstreams?.anthropic ??
        process.env["AGENTSHUNT_ANTHROPIC_UPSTREAM"] ??
        "https://api.anthropic.com"
      ).replace(/\/+$/, ""),
      openai: (
        options?.upstreams?.openai ??
        process.env["AGENTSHUNT_OPENAI_UPSTREAM"] ??
        "https://api.openai.com"
      ).replace(/\/+$/, ""),
      gemini: (
        options?.upstreams?.gemini ??
        process.env["AGENTSHUNT_GEMINI_UPSTREAM"] ??
        "https://generativelanguage.googleapis.com"
      ).replace(/\/+$/, "")
    };

    this.vault = new SecretVault();
    if (options?.loadEnv !== false) {
      this.vault.loadEnvFilesFromDir(
        options?.cwd ?? process.cwd(),
        options?.envFiles
      );
    }

    this.firewall = new RuntimeFirewall(options?.firewall);
    this.store = new SessionStore({
      dataDir: options?.dataDir,
      persist: options?.persistSessions ?? true,
      initialLabel: options?.sessionLabel ?? "Live Session"
    });

    this.uiDistDir =
      options?.uiDistDir ?? path.resolve(__dirname, "ui");
  }

  get port(): number {
    return this.actualPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.actualPort}`;
  }

  get uiUrl(): string {
    return `${this.baseUrl}/__shunt`;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string; uiUrl: string }> {
    if (this.server) {
      return {
        host: this.host,
        port: this.actualPort,
        baseUrl: this.baseUrl,
        uiUrl: this.uiUrl
      };
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      srv.once("error", reject);
      srv.listen(this.requestedPort, this.host, () => {
        srv.off("error", reject);
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        resolve();
      });
    });

    return {
      host: this.host,
      port: this.actualPort,
      baseUrl: this.baseUrl,
      uiUrl: this.uiUrl
    };
  }

  async stop(): Promise<void> {
    this.firewall.rejectAllPending("AgentShunt server shutting down.");
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed clients
      }
    }
    this.sseClients.clear();

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  getSnapshot(): ShuntStateSnapshot {
    const active = this.store.getActiveSession();
    return {
      sessionId: active.id,
      proxyPort: this.actualPort,
      proxyHost: this.host,
      upstreams: { ...this.upstreams },
      config: this.firewall.getConfig(),
      totals: this.store.computeActiveTotals(),
      armedSecrets: this.vault.getArmedSecrets(),
      pendingTurns: this.firewall.getPendingTurns(),
      sessions: this.store.listSessionSummaries(),
      turns: active.turns.map((t) => stripHeavyReplayFieldsForUi(t))
    };
  }

  broadcast(event: ShuntEvent): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const url = req.url ?? "/";

    // 1. DevTools UI & Control Plane endpoints
    if (
      url === "/" ||
      url === "/__shunt" ||
      url.startsWith("/__shunt/") ||
      url.startsWith("/assets/")
    ) {
      if (url === "/") {
        res.writeHead(302, { Location: "/__shunt/" });
        res.end();
        return;
      }
      if (url === "/__shunt") {
        res.writeHead(302, { Location: "/__shunt/" });
        res.end();
        return;
      }
      if (url.startsWith("/__shunt/events")) {
        this.handleUiEventsStream(req, res);
        return;
      }
      if (url.startsWith("/__shunt/api/")) {
        await this.handleControlApi(req, res, url);
        return;
      }
      this.serveUiStatic(url, res);
      return;
    }

    // 2. LLM / Agent Transparent Proxy
    await this.handleProxyRequest(req, res);
  }

  private handleUiEventsStream(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });

    const snapshot = this.getSnapshot();
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    this.sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(keepAlive);
        this.sseClients.delete(res);
      }
    }, 15_000);

    req.on("close", () => {
      clearInterval(keepAlive);
      this.sseClients.delete(res);
    });
  }

  private async handleControlApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: string
  ): Promise<void> {
    const cleanUrl = url.split("?")[0] ?? url;

    // Local CORS headers for dev server
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (cleanUrl === "/__shunt/api/state" && req.method === "GET") {
        sendJson(res, 200, this.getSnapshot());
        return;
      }

      if (cleanUrl === "/__shunt/api/config" && (req.method === "PATCH" || req.method === "POST")) {
        const body = await readJsonBody(req);
        const updated = this.firewall.updateConfig(body as Partial<FirewallConfig>);
        this.broadcast({ type: "config_updated", payload: updated });
        sendJson(res, 200, updated);
        return;
      }

      if (cleanUrl === "/__shunt/api/sessions" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { label?: string };
        this.store.createSession(body.label || `Session ${this.store.listSessionSummaries().length + 1}`);
        this.firewall.resetHistory();
        const snap = this.getSnapshot();
        this.broadcast({ type: "session_changed", payload: snap });
        sendJson(res, 201, snap);
        return;
      }

      if (cleanUrl === "/__shunt/api/sessions/select" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { sessionId?: string };
        if (!body.sessionId || !this.store.selectSession(body.sessionId)) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }
        this.firewall.resetHistory();
        const snap = this.getSnapshot();
        this.broadcast({ type: "session_changed", payload: snap });
        sendJson(res, 200, snap);
        return;
      }

      if (cleanUrl === "/__shunt/api/sessions/clear" && req.method === "POST") {
        this.store.clearActiveSession();
        this.firewall.resetHistory();
        const snap = this.getSnapshot();
        this.broadcast({ type: "session_changed", payload: snap });
        sendJson(res, 200, snap);
        return;
      }

      if (cleanUrl === "/__shunt/api/pending/resolve" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          id?: string;
          approved?: boolean;
          reason?: string;
        };
        if (!body.id) {
          sendJson(res, 400, { error: "Missing pending turn id" });
          return;
        }
        const ok = this.firewall.resolvePendingTurn(
          body.id,
          Boolean(body.approved),
          body.reason
        );
        if (!ok) {
          sendJson(res, 404, { error: "Pending turn not found" });
          return;
        }
        this.broadcast({
          type: "pending_resolved",
          payload: { id: body.id, approved: Boolean(body.approved) }
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (cleanUrl === "/__shunt/api/vault/add" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { label?: string; value?: string };
        if (!body.value || body.value.length < 4) {
          sendJson(res, 400, { error: "Secret value must be at least 4 characters." });
          return;
        }
        this.vault.registerSecret(body.value, "ENV", body.label || "CUSTOM_SECRET", "env");
        const snap = this.getSnapshot();
        this.broadcast({ type: "snapshot", payload: snap });
        sendJson(res, 200, { armedSecrets: snap.armedSecrets });
        return;
      }

      if (cleanUrl === "/__shunt/api/demo/run" && req.method === "POST") {
        if (!this.onDemoTrigger) {
          sendJson(res, 400, { error: "Demo runner is not configured." });
          return;
        }
        if (this.demoRunning) {
          sendJson(res, 409, { error: "Demo simulation is already running." });
          return;
        }
        this.demoRunning = true;
        sendJson(res, 202, { started: true });
        void this.onDemoTrigger(this.baseUrl).finally(() => {
          this.demoRunning = false;
        });
        return;
      }

      sendJson(res, 404, { error: "Unknown AgentShunt API route" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  }

  private serveUiStatic(url: string, res: http.ServerResponse): void {
    const clean = url.split("?")[0] ?? "/";
    let relPath = clean.startsWith("/__shunt/")
      ? clean.slice("/__shunt/".length)
      : clean.replace(/^\/+/, "");
    if (!relPath || relPath === "/") {
      relPath = "index.html";
    }

    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, "");
    let fullPath = path.join(this.uiDistDir, safePath);

    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      fullPath = path.join(this.uiDistDir, "index.html");
    }

    if (!fs.existsSync(fullPath)) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(
        "AgentShunt UI bundle not found. Run `npm run build` first or run Vite dev server."
      );
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    fs.createReadStream(fullPath).pipe(res);
  }

  private async handleProxyRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const startedAt = Date.now();
    const rawUrl = req.url ?? "/";
    const method = req.method ?? "POST";
    const route = resolveRoute(rawUrl, req.headers, this.upstreams);

    const rawBodyBuf = await readRawBody(req);
    const rawBodyStr = rawBodyBuf.toString("utf8");

    // Non-JSON or GET requests (e.g. GET /v1/models): pass through transparently
    let parsedBody: unknown = null;
    let isJsonBody = false;
    if (rawBodyStr.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawBodyStr);
        isJsonBody = true;
      } catch {
        isJsonBody = false;
      }
    }

    if (!isJsonBody || method === "GET" || method === "HEAD") {
      await this.passthroughRaw(req, res, route.upstreamBaseUrl, route.upstreamPath, rawBodyBuf);
      return;
    }

    // 1. Outbound Two-Way Secret Redaction (never mutates user's original local files, only wire payload)
    const fwConfig = this.firewall.getConfig();
    const { sanitized: sanitizedBody, redactions } = this.vault.redactJsonValue(
      parsedBody,
      {
        redactEnv: fwConfig.redactEnvSecrets,
        redactPatterns: fwConfig.redactPatternSecrets
      }
    );
    const redactionMap = new Map<string, RedactionEvent>();
    for (const r of redactions) {
      redactionMap.set(r.placeholder, r);
    }

    // 2. Normalize request & compute Context Diff + Prompt Cache Breakpoint analysis
    const normalized = normalizeRequest(route.provider, route.upstreamPath, sanitizedBody);
    const activeSession = this.store.getActiveSession();
    const turnNumber = activeSession.turns.length + 1;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const requestHash = shortHash(
      `${route.provider}:${route.endpointLabel}:${JSON.stringify(sanitizedBody)}`
    );

    const prevTurn = this.store.getLastCompletedTurn();
    const contextDiff = computeContextDiff(
      prevTurn
        ? { id: prevTurn.id, segments: prevTurn.contextDiff.breakdown.segments }
        : null,
      normalized.segments,
      normalized.model
    );

    // 3. Runtime Firewall Check (Kill Switch, Budget Cap, Loop Breaker, Live Breakpoint)
    const sessionSpendUsd = this.store.getSessionSpendUsd();
    let decision = this.firewall.evaluateOutbound({
      sessionSpendUsd,
      requestHash,
      latestToolCalls: normalized.requestToolCalls,
      turnNumber
    });

    if (decision.action === "hold") {
      const pendingTurn: PendingTurn = {
        id: turnId,
        turnNumber,
        timestamp: startedAt,
        provider: route.provider,
        model: normalized.model,
        path: route.endpointLabel,
        estimatedInputTokens: contextDiff.breakdown.totalTokens,
        redactionCount: redactions.reduce((sum, r) => sum + r.outboundCount, 0),
        toolCallSummary:
          normalized.requestToolCalls.length > 0
            ? normalized.requestToolCalls[normalized.requestToolCalls.length - 1]!.name
            : "prompt",
        requestPreview: normalized.promptPreview,
        requestBodySanitized: sanitizedBody
      };
      this.broadcast({ type: "pending_added", payload: pendingTurn });
      const verdict = await this.firewall.holdPendingTurn(pendingTurn);
      if (!verdict.approved) {
        decision = {
          action: "block",
          rule: "manual_block",
          reason:
            verdict.reason ??
            "Blocked manually by developer from AgentShunt breakpoint inspector."
        };
      } else {
        decision = { action: "allow" };
      }
    }

    if (decision.action === "block") {
      const formatted = formatProviderBlockResponse(route.provider, decision);
      const blockedTurn: TurnRecord = {
        id: turnId,
        sessionId: activeSession.id,
        turnNumber,
        timestamp: startedAt,
        provider: route.provider,
        method,
        path: route.upstreamPath,
        endpointLabel: route.endpointLabel,
        model: normalized.model,
        stream: normalized.stream,
        status: "blocked",
        httpStatus: formatted.statusCode,
        ttftMs: null,
        latencyMs: Date.now() - startedAt,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0
        },
        cost: {
          inputUsd: 0,
          outputUsd: 0,
          cacheReadUsd: 0,
          cacheWriteUsd: 0,
          totalUsd: 0,
          savedByCacheUsd: 0,
          knownPricing: true
        },
        redactions: Array.from(redactionMap.values()),
        contextDiff,
        requestToolCalls: normalized.requestToolCalls,
        responseToolCalls: [],
        responseText: "",
        thinkingText: "",
        stopReason: "firewall_blocked",
        firewall: decision,
        requestHash,
        errorMessage: decision.reason,
        requestSanitized: sanitizedBody,
        responseSanitized: formatted.body
      };

      this.store.addTurn(blockedTurn);
      this.store.updateTurn(blockedTurn, true);
      this.broadcast({
        type: "turn_completed",
        payload: stripHeavyReplayFieldsForUi(blockedTurn)
      });

      const bodyStr = JSON.stringify(formatted.body);
      res.writeHead(formatted.statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "X-AgentShunt-Blocked": decision.rule ?? "blocked"
      });
      res.end(bodyStr);
      return;
    }

    // 4. Zero-Cost Deterministic Replay Mode
    if (fwConfig.replayMode) {
      const replaySource = this.store.findReplayMatch(
        fwConfig.replaySessionId,
        requestHash,
        route.provider,
        route.endpointLabel
      );
      if (replaySource) {
        await this.serveReplayedTurn({
          res,
          turnId,
          sessionId: activeSession.id,
          turnNumber,
          startedAt,
          route,
          method,
          normalized,
          redactionMap,
          contextDiff,
          requestHash,
          sanitizedBody,
          replaySource
        });
        return;
      }
    }

    // 5. Record turn in-flight & forward sanitized payload to real upstream
    this.firewall.recordAllowedTurn(turnNumber, requestHash, normalized.requestToolCalls);

    const turn: TurnRecord = {
      id: turnId,
      sessionId: activeSession.id,
      turnNumber,
      timestamp: startedAt,
      provider: route.provider,
      method,
      path: route.upstreamPath,
      endpointLabel: route.endpointLabel,
      model: normalized.model,
      stream: normalized.stream,
      status: "streaming",
      httpStatus: 0,
      ttftMs: null,
      latencyMs: 0,
      usage: {
        inputTokens: contextDiff.breakdown.totalTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: contextDiff.breakdown.totalTokens,
        estimated: true
      },
      cost: calculateCost(normalized.model, {
        inputTokens: contextDiff.breakdown.totalTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: contextDiff.breakdown.totalTokens,
        estimated: true
      }),
      redactions: Array.from(redactionMap.values()),
      contextDiff,
      requestToolCalls: normalized.requestToolCalls,
      responseToolCalls: [],
      responseText: "",
      thinkingText: "",
      stopReason: null,
      firewall: decision,
      requestHash,
      requestSanitized: sanitizedBody,
      responseSanitized: null
    };

    this.store.addTurn(turn);
    this.broadcast({
      type: "turn_started",
      payload: stripHeavyReplayFieldsForUi(turn)
    });

    const outboundPayloadBuf = Buffer.from(JSON.stringify(sanitizedBody), "utf8");
    await this.forwardToUpstream({
      req,
      res,
      turn,
      route,
      outboundPayloadBuf,
      redactionMap,
      startedAt
    });
  }

  private async serveReplayedTurn(params: {
    res: http.ServerResponse;
    turnId: string;
    sessionId: string;
    turnNumber: number;
    startedAt: number;
    route: ReturnType<typeof resolveRoute>;
    method: string;
    normalized: ReturnType<typeof normalizeRequest>;
    redactionMap: Map<string, RedactionEvent>;
    contextDiff: ReturnType<typeof computeContextDiff>;
    requestHash: string;
    sanitizedBody: unknown;
    replaySource: TurnRecord;
  }): Promise<void> {
    const { res, replaySource, redactionMap } = params;
    const isSse =
      Boolean(replaySource.rawSseChunks && replaySource.rawSseChunks.length > 0);
    const contentType =
      replaySource.rawResponseContentType ??
      (isSse ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");

    res.writeHead(replaySource.httpStatus || 200, {
      "Content-Type": contentType,
      "X-AgentShunt-Replay": replaySource.id
    });

    if (isSse && replaySource.rawSseChunks) {
      const unredactor = this.vault.createSseStreamUnredactor(redactionMap);
      for (const chunk of replaySource.rawSseChunks) {
        const restored = unredactor.push(chunk);
        if (restored) {
          res.write(restored);
        }
      }
      const tail = unredactor.flush();
      if (tail) res.write(tail);
      res.end();
    } else {
      const raw = replaySource.rawResponseBody ?? JSON.stringify(replaySource.responseSanitized ?? {});
      const { restored } = this.vault.restoreString(raw, redactionMap);
      res.end(restored);
    }

    const replayedTurn: TurnRecord = {
      id: params.turnId,
      sessionId: params.sessionId,
      turnNumber: params.turnNumber,
      timestamp: params.startedAt,
      provider: params.route.provider,
      method: params.method,
      path: params.route.upstreamPath,
      endpointLabel: params.route.endpointLabel,
      model: replaySource.model,
      stream: isSse,
      status: "replayed",
      httpStatus: replaySource.httpStatus || 200,
      ttftMs: Math.max(1, Date.now() - params.startedAt),
      latencyMs: Math.max(1, Date.now() - params.startedAt),
      usage: { ...replaySource.usage },
      cost: {
        inputUsd: 0,
        outputUsd: 0,
        cacheReadUsd: 0,
        cacheWriteUsd: 0,
        totalUsd: 0,
        savedByCacheUsd: replaySource.cost.totalUsd,
        knownPricing: true
      },
      redactions: Array.from(redactionMap.values()),
      contextDiff: params.contextDiff,
      requestToolCalls: params.normalized.requestToolCalls,
      responseToolCalls: replaySource.responseToolCalls,
      responseText: replaySource.responseText,
      thinkingText: replaySource.thinkingText,
      stopReason: replaySource.stopReason,
      firewall: { action: "allow" },
      requestHash: params.requestHash,
      replayedFromTurnId: replaySource.id,
      requestSanitized: params.sanitizedBody,
      responseSanitized: replaySource.responseSanitized
    };

    this.store.addTurn(replayedTurn);
    this.store.updateTurn(replayedTurn, true);
    this.broadcast({
      type: "turn_completed",
      payload: stripHeavyReplayFieldsForUi(replayedTurn)
    });
  }

  private async forwardToUpstream(params: {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    turn: TurnRecord;
    route: ReturnType<typeof resolveRoute>;
    outboundPayloadBuf: Buffer;
    redactionMap: Map<string, RedactionEvent>;
    startedAt: number;
  }): Promise<void> {
    const { req, res, turn, route, outboundPayloadBuf, redactionMap, startedAt } = params;
    const targetUrl = new URL(route.upstreamPath, route.upstreamBaseUrl);
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
      forwardHeaders[key] = val;
    }
    forwardHeaders["host"] = targetUrl.host;
    forwardHeaders["content-length"] = String(outboundPayloadBuf.byteLength);
    // Request uncompressed response so streaming inspection & two-way un-redaction stay exact
    forwardHeaders["accept-encoding"] = "identity";

    await new Promise<void>((resolve) => {
      const upstreamReq = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: targetUrl.pathname + targetUrl.search,
          method: req.method ?? "POST",
          headers: forwardHeaders
        },
        (upstreamRes) => {
          const statusCode = upstreamRes.statusCode ?? 502;
          const contentType = String(upstreamRes.headers["content-type"] ?? "");
          const isSse = contentType.includes("text/event-stream");

          const responseHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (v === undefined) continue;
            const lower = k.toLowerCase();
            if (lower === "content-length" || lower === "transfer-encoding" || lower === "connection") {
              continue;
            }
            responseHeaders[k] = v;
          }
          responseHeaders["x-agentshunt-turn"] = turn.id;

          turn.httpStatus = statusCode;
          turn.rawResponseContentType = contentType;
          res.writeHead(statusCode, responseHeaders);

          if (isSse) {
            const accumulator = new ProviderStreamAccumulator(
              route.provider,
              turn.model,
              turn.contextDiff.breakdown.totalTokens
            );
            const unredactor = this.vault.createSseStreamUnredactor(redactionMap);
            const rawSseChunks: string[] = [];
            let lastBroadcastAt = 0;

            upstreamRes.setEncoding("utf8");
            upstreamRes.on("data", (chunk: string) => {
              if (turn.ttftMs === null) {
                turn.ttftMs = Date.now() - startedAt;
              }
              rawSseChunks.push(chunk);
              accumulator.pushChunk(chunk);

              const restoredChunk = unredactor.push(chunk);
              if (restoredChunk) {
                res.write(restoredChunk);
              }

              const now = Date.now();
              if (now - lastBroadcastAt >= 120) {
                lastBroadcastAt = now;
                const snap = accumulator.snapshot();
                turn.model = snap.model;
                turn.usage = snap.usage;
                turn.cost = calculateCost(turn.model, snap.usage);
                turn.responseText = snap.responseText;
                turn.thinkingText = snap.thinkingText;
                turn.responseToolCalls = snap.toolCalls;
                turn.redactions = Array.from(redactionMap.values());
                turn.latencyMs = now - startedAt;
                this.broadcast({
                  type: "turn_updated",
                  payload: stripHeavyReplayFieldsForUi(turn)
                });
              }
            });

            upstreamRes.on("end", () => {
              const tail = unredactor.flush();
              if (tail) {
                res.write(tail);
              }
              res.end();

              const final = accumulator.finalize();
              turn.model = final.model;
              turn.usage = final.usage;
              turn.cost = calculateCost(turn.model, final.usage);
              turn.responseText = final.responseText;
              turn.thinkingText = final.thinkingText;
              turn.responseToolCalls = final.toolCalls;
              turn.stopReason = final.stopReason;
              turn.latencyMs = Date.now() - startedAt;
              turn.status = statusCode >= 400 ? "error" : "completed";
              turn.redactions = Array.from(redactionMap.values());
              turn.contextDiff = {
                ...turn.contextDiff,
                cacheDiagnosis: reconcileCacheDiagnosisWithUsage(
                  turn.contextDiff.cacheDiagnosis,
                  turn.usage,
                  turn.model
                )
              };
              turn.rawSseChunks = rawSseChunks;
              turn.responseSanitized = {
                text: final.responseText,
                thinking: final.thinkingText || undefined,
                tool_calls: final.toolCalls,
                stop_reason: final.stopReason,
                usage: final.usage
              };

              this.firewall.recordResponseToolCalls(
                turn.turnNumber,
                final.toolCalls
              );
              this.store.updateTurn(turn, true);
              this.broadcast({
                type: "turn_completed",
                payload: stripHeavyReplayFieldsForUi(turn)
              });
              resolve();
            });

            upstreamRes.on("error", (err) => {
              this.finalizeErrorTurn(turn, startedAt, err.message);
              try {
                res.end();
              } catch {
                // ignore
              }
              resolve();
            });
          } else {
            const chunks: Buffer[] = [];
            upstreamRes.on("data", (chunk: Buffer) => {
              if (turn.ttftMs === null) {
                turn.ttftMs = Date.now() - startedAt;
              }
              chunks.push(chunk);
            });
            upstreamRes.on("end", () => {
              const rawText = Buffer.concat(chunks).toString("utf8");
              let parsedResp: unknown = rawText;
              let outputToClient = rawText;

              try {
                const jsonResp = JSON.parse(rawText);
                parsedResp = jsonResp;
                const { restored } = this.vault.restoreJsonValue(
                  structuredClone(jsonResp),
                  redactionMap
                );
                outputToClient = JSON.stringify(restored);
              } catch {
                const { restored } = this.vault.restoreString(rawText, redactionMap);
                outputToClient = restored;
              }

              res.end(outputToClient);

              const final = parseNonStreamingResponse(
                route.provider,
                turn.model,
                turn.contextDiff.breakdown.totalTokens,
                parsedResp
              );
              turn.model = final.model;
              turn.usage = final.usage;
              turn.cost = calculateCost(turn.model, final.usage);
              turn.responseText = final.responseText;
              turn.thinkingText = final.thinkingText;
              turn.responseToolCalls = final.toolCalls;
              turn.stopReason = final.stopReason;
              turn.latencyMs = Date.now() - startedAt;
              turn.status = statusCode >= 400 ? "error" : "completed";
              turn.redactions = Array.from(redactionMap.values());
              turn.contextDiff = {
                ...turn.contextDiff,
                cacheDiagnosis: reconcileCacheDiagnosisWithUsage(
                  turn.contextDiff.cacheDiagnosis,
                  turn.usage,
                  turn.model
                )
              };
              turn.rawResponseBody = rawText;
              turn.responseSanitized = parsedResp;

              if (statusCode >= 400 && parsedResp && typeof parsedResp === "object") {
                const errObj = (parsedResp as Record<string, unknown>)["error"];
                if (errObj && typeof errObj === "object" && typeof (errObj as Record<string, unknown>)["message"] === "string") {
                  turn.errorMessage = (errObj as Record<string, unknown>)["message"] as string;
                }
              }

              this.firewall.recordResponseToolCalls(
                turn.turnNumber,
                final.toolCalls
              );
              this.store.updateTurn(turn, true);
              this.broadcast({
                type: "turn_completed",
                payload: stripHeavyReplayFieldsForUi(turn)
              });
              resolve();
            });
          }
        }
      );

      upstreamReq.on("error", (err) => {
        this.finalizeErrorTurn(turn, startedAt, `Upstream connection failed: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        }
        res.end(
          JSON.stringify({
            error: {
              type: "agentshunt_upstream_error",
              message: err.message
            }
          })
        );
        resolve();
      });

      upstreamReq.write(outboundPayloadBuf);
      upstreamReq.end();
    });
  }

  private finalizeErrorTurn(
    turn: TurnRecord,
    startedAt: number,
    message: string
  ): void {
    turn.status = "error";
    turn.httpStatus = turn.httpStatus || 502;
    turn.latencyMs = Date.now() - startedAt;
    turn.errorMessage = message;
    this.store.updateTurn(turn, true);
    this.broadcast({
      type: "turn_completed",
      payload: stripHeavyReplayFieldsForUi(turn)
    });
  }

  private async passthroughRaw(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    upstreamBaseUrl: string,
    upstreamPath: string,
    body: Buffer
  ): Promise<void> {
    const targetUrl = new URL(upstreamPath, upstreamBaseUrl);
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers["host"] = targetUrl.host;
    if (body.byteLength > 0) {
      headers["content-length"] = String(body.byteLength);
    }

    await new Promise<void>((resolve) => {
      const upstreamReq = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: targetUrl.pathname + targetUrl.search,
          method: req.method ?? "GET",
          headers
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolve);
          upstreamRes.on("error", () => {
            res.end();
            resolve();
          });
        }
      );

      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        }
        res.end(JSON.stringify({ error: err.message }));
        resolve();
      });

      if (body.byteLength > 0) {
        upstreamReq.write(body);
      }
      upstreamReq.end();
    });
  }
}

function stripHeavyReplayFieldsForUi(turn: TurnRecord): TurnRecord {
  const { rawSseChunks: _chunks, rawResponseBody: _body, ...uiSafe } = turn;
  return uiSafe;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readRawBody(req);
  if (buf.byteLength === 0) return {};
  const parsed = JSON.parse(buf.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}
