import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectToolSchemaDrift } from "./context-diff.js";
import { lookupModelPricing, roundUsd } from "./pricing.js";
import { estimateTokens } from "./providers.js";
import { AGENTSHUNT_VERSION } from "./version.js";

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  source: string;
}

export interface McpToolTokenStat {
  name: string;
  totalTokens: number;
  descriptionTokens: number;
  inputSchemaTokens: number;
  outputSchemaTokens: number;
  hasOutputSchema: boolean;
}

export interface McpServerAuditResult {
  name: string;
  source: string;
  commandPreview: string;
  status: "ok" | "error";
  error?: string;
  serverInfo?: { name: string; version: string };
  toolCount: number;
  totalTokens: number;
  toolsTokens: number;
  descriptionTokens: number;
  inputSchemaTokens: number;
  outputSchemaTokens: number;
  instructionsTokens: number;
  outputSchemaSharePct: number;
  topTools: McpToolTokenStat[];
  runsCompleted: number;
  deterministicOrder: boolean;
  schemaStable: boolean;
  reorderedPreview?: string;
  opus20TurnWarmUsd: number;
  opus20TurnBrokenOrderUsd: number;
  sonnet20TurnWarmUsd: number;
  sonnet20TurnBrokenOrderUsd: number;
  durationMs: number;
}

export interface McpAuditOptions {
  configPath?: string;
  cwd?: string;
  homeDir?: string;
  servers?: McpServerSpec[];
  runs?: number;
  timeoutMs?: number;
}

export interface McpAuditReport {
  generatedAt: string;
  auditorVersion: string;
  runsPerServer: number;
  serversAudited: number;
  serversSucceeded: number;
  serversFailed: number;
  unstableOrderCount: number;
  totalTools: number;
  totalTokensPerTurn: number;
  totalOutputSchemaTokens: number;
  outputSchemaSharePct: number;
  opus20TurnWarmUsd: number;
  opus20TurnBrokenOrderUsd: number;
  sonnet20TurnWarmUsd: number;
  sonnet20TurnBrokenOrderUsd: number;
  servers: McpServerAuditResult[];
}

interface McpProbeSnapshot {
  serverInfo?: { name: string; version: string };
  instructions: string;
  tools: Array<Record<string, unknown>>;
  rawToolsJson: string;
  durationMs: number;
}

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function resolveWindowsExecutable(cmd: string): string {
  if (cmd.includes("\\") || cmd.includes("/") || path.extname(cmd)) {
    return cmd;
  }
  const pathEnv = process.env["PATH"] ?? "";
  const pathext = (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean);
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of pathext) {
      const candidate = path.join(dir, cmd + ext);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return cmd;
}

function spawnMcpProcess(spec: McpServerSpec): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(spec.env ?? {})
  };
  const cwd = spec.cwd ?? process.cwd();
  if (process.platform !== "win32") {
    return spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
  }
  const resolved = resolveWindowsExecutable(spec.command);
  const lower = resolved.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const comspec = process.env["ComSpec"] || "cmd.exe";
    const commandLine = [resolved, ...spec.args].map(quoteWindowsArg).join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: true
    });
  }
  return spawn(resolved, spec.args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"]
  });
}

function terminateChildTree(child: ChildProcess): void {
  try {
    child.stdin?.end();
  } catch {
    // Ignore close errors
  }
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 4000
      });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Best effort cleanup
    }
  }
}

function parseServerMap(
  rawMap: unknown,
  source: string,
  out: McpServerSpec[],
  seenKeys: Set<string>
): void {
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return;
  for (const [name, cfg] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    const rec = cfg as Record<string, unknown>;
    const command = typeof rec["command"] === "string" ? rec["command"].trim() : "";
    if (!command) continue;
    const args = Array.isArray(rec["args"])
      ? rec["args"].filter((a): a is string => typeof a === "string")
      : [];
    const envRaw = rec["env"];
    const env: Record<string, string> = {};
    if (envRaw && typeof envRaw === "object" && !Array.isArray(envRaw)) {
      for (const [k, v] of Object.entries(envRaw as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = v;
      }
    }
    const dedupKey = `${name}::${command}::${JSON.stringify(args)}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    out.push({
      name,
      command,
      args,
      env: Object.keys(env).length > 0 ? env : undefined,
      source
    });
  }
}

export function discoverMcpConfigServers(options?: {
  configPath?: string;
  cwd?: string;
  homeDir?: string;
}): McpServerSpec[] {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());

  const candidates: string[] = [];
  if (options?.configPath) {
    const resolved = path.resolve(options.configPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`MCP config file not found: ${resolved}`);
    }
    candidates.push(resolved);
  } else {
    candidates.push(
      path.join(cwd, ".mcp.json"),
      path.join(cwd, ".cursor", "mcp.json"),
      path.join(homeDir, ".claude.json"),
      path.join(homeDir, ".cursor", "mcp.json")
    );
    if (process.platform === "win32") {
      const appData = process.env["APPDATA"] ?? path.join(homeDir, "AppData", "Roaming");
      candidates.push(path.join(appData, "Claude", "claude_desktop_config.json"));
    } else if (process.platform === "darwin") {
      candidates.push(
        path.join(
          homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json"
        )
      );
    } else {
      candidates.push(path.join(homeDir, ".config", "Claude", "claude_desktop_config.json"));
    }
  }

  const servers: McpServerSpec[] = [];
  const seenKeys = new Set<string>();

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    parseServerMap(obj["mcpServers"], filePath, servers, seenKeys);
    if (obj["projects"] && typeof obj["projects"] === "object" && !Array.isArray(obj["projects"])) {
      for (const [projPath, projCfg] of Object.entries(obj["projects"] as Record<string, unknown>)) {
        if (projCfg && typeof projCfg === "object" && !Array.isArray(projCfg)) {
          parseServerMap(
            (projCfg as Record<string, unknown>)["mcpServers"],
            `${filePath} (${path.basename(projPath)})`,
            servers,
            seenKeys
          );
        }
      }
    }
  }

  return servers;
}

export async function probeStdioMcpServer(
  spec: McpServerSpec,
  options?: { timeoutMs?: number }
): Promise<McpProbeSnapshot> {
  const timeoutMs = options?.timeoutMs ?? 25_000;
  const startedAt = Date.now();
  const child = spawnMcpProcess(spec);

  const pending = new Map<
    number,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  let stdoutBuf: Buffer = Buffer.alloc(0);
  let stderrSnippet = "";
  let settledExitError: Error | null = null;

  const failAllPending = (err: Error): void => {
    settledExitError = err;
    for (const [id, p] of pending.entries()) {
      pending.delete(id);
      p.reject(err);
    }
  };

  const handleJsonLine = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = rec["id"];
      if (typeof id === "number" && pending.has(id)) {
        const entry = pending.get(id)!;
        pending.delete(id);
        entry.resolve(rec);
      }
    }
  };

  const drainStdout = (): void => {
    while (stdoutBuf.length > 0) {
      const preview = stdoutBuf.subarray(0, Math.min(64, stdoutBuf.length)).toString("utf8");
      if (/^Content-Length:/i.test(preview.trimStart())) {
        const sepIdx = stdoutBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const headerText = stdoutBuf.subarray(0, sepIdx).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          stdoutBuf = stdoutBuf.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(match[1]);
        const bodyStart = sepIdx + 4;
        if (stdoutBuf.length < bodyStart + len) return;
        const bodyText = stdoutBuf.subarray(bodyStart, bodyStart + len).toString("utf8");
        stdoutBuf = stdoutBuf.subarray(bodyStart + len);
        handleJsonLine(bodyText);
        continue;
      }

      const nlIdx = stdoutBuf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const lineText = stdoutBuf.subarray(0, nlIdx).toString("utf8");
      stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
      handleJsonLine(lineText);
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    drainStdout();
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrSnippet.length < 600) {
      stderrSnippet += chunk.toString("utf8");
    }
  });

  child.on("error", (err) => {
    failAllPending(new Error(`Failed to spawn MCP server: ${err.message}`));
  });

  child.on("exit", (code, signal) => {
    if (pending.size > 0) {
      const detail = stderrSnippet.trim().slice(0, 240);
      failAllPending(
        new Error(
          `MCP server exited before responding (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`
        )
      );
    }
  });

  const sendMessage = (payload: Record<string, unknown>): void => {
    if (!child.stdin || child.stdin.destroyed) {
      throw new Error("MCP server stdin is closed.");
    }
    child.stdin.write(JSON.stringify(payload) + "\n");
  };

  const requestRpc = (
    id: number,
    method: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    if (settledExitError) {
      return Promise.reject(settledExitError);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);

      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      try {
        sendMessage({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {})
        });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  try {
    const initResp = await requestRpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: {
        name: "agentshunt-mcp-audit",
        version: AGENTSHUNT_VERSION
      }
    });

    if (initResp["error"]) {
      const errObj = initResp["error"] as Record<string, unknown>;
      throw new Error(`initialize error: ${String(errObj["message"] ?? JSON.stringify(errObj))}`);
    }

    const initResult = (initResp["result"] as Record<string, unknown> | undefined) ?? {};
    const rawInfo = initResult["serverInfo"] as Record<string, unknown> | undefined;
    const serverInfo =
      rawInfo && typeof rawInfo["name"] === "string"
        ? {
            name: rawInfo["name"],
            version: typeof rawInfo["version"] === "string" ? rawInfo["version"] : "unknown"
          }
        : undefined;
    const instructions =
      typeof initResult["instructions"] === "string" ? initResult["instructions"] : "";

    sendMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized"
    });

    const allTools: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    let nextId = 2;

    for (let page = 0; page < 10; page += 1) {
      const listResp = await requestRpc(
        nextId,
        "tools/list",
        cursor ? { cursor } : {}
      );
      nextId += 1;

      if (listResp["error"]) {
        const errObj = listResp["error"] as Record<string, unknown>;
        throw new Error(`tools/list error: ${String(errObj["message"] ?? JSON.stringify(errObj))}`);
      }

      const listResult = (listResp["result"] as Record<string, unknown> | undefined) ?? {};
      const pageTools = Array.isArray(listResult["tools"])
        ? (listResult["tools"] as Array<Record<string, unknown>>)
        : [];
      allTools.push(...pageTools);

      const nextCursor = listResult["nextCursor"];
      if (typeof nextCursor === "string" && nextCursor.length > 0) {
        cursor = nextCursor;
      } else {
        break;
      }
    }

    return {
      serverInfo,
      instructions,
      tools: allTools,
      rawToolsJson: JSON.stringify(allTools),
      durationMs: Date.now() - startedAt
    };
  } finally {
    terminateChildTree(child);
  }
}

function estimate20TurnOverhead(
  tokens: number,
  model: string
): { warmUsd: number; brokenOrderUsd: number } {
  const { pricing } = lookupModelPricing(model);
  const warmUsd =
    (tokens / 1_000_000) * (pricing.cacheWritePerMillion + 19 * pricing.cacheReadPerMillion);
  const brokenOrderUsd = (tokens / 1_000_000) * (20 * pricing.cacheWritePerMillion);
  return {
    warmUsd: roundUsd(warmUsd),
    brokenOrderUsd: roundUsd(brokenOrderUsd)
  };
}

function computeServerStats(
  spec: McpServerSpec,
  snapshots: McpProbeSnapshot[]
): McpServerAuditResult {
  const first = snapshots[0]!;
  const toolStats: McpToolTokenStat[] = first.tools.map((tool, idx) => {
    const name = typeof tool["name"] === "string" ? tool["name"] : `tool_${idx}`;
    const descStr = typeof tool["description"] === "string" ? tool["description"] : "";
    const inputStr = tool["inputSchema"] !== undefined ? JSON.stringify(tool["inputSchema"]) : "";
    const outputStr =
      tool["outputSchema"] !== undefined ? JSON.stringify(tool["outputSchema"]) : "";
    const totalTokens = estimateTokens(JSON.stringify(tool));
    return {
      name,
      totalTokens,
      descriptionTokens: estimateTokens(descStr),
      inputSchemaTokens: estimateTokens(inputStr),
      outputSchemaTokens: estimateTokens(outputStr),
      hasOutputSchema: tool["outputSchema"] !== undefined
    };
  });

  const toolsTokens = estimateTokens(first.rawToolsJson);
  const descriptionTokens = toolStats.reduce((sum, t) => sum + t.descriptionTokens, 0);
  const inputSchemaTokens = toolStats.reduce((sum, t) => sum + t.inputSchemaTokens, 0);
  const outputSchemaTokens = toolStats.reduce((sum, t) => sum + t.outputSchemaTokens, 0);
  const instructionsTokens = estimateTokens(first.instructions);
  const totalTokens = toolsTokens + instructionsTokens;
  const outputSchemaSharePct =
    totalTokens > 0 ? Math.round((outputSchemaTokens / totalTokens) * 1000) / 10 : 0;

  let deterministicOrder = true;
  let schemaStable = true;
  let reorderedPreview: string | undefined;

  for (let i = 1; i < snapshots.length; i += 1) {
    const drift = detectToolSchemaDrift(first.rawToolsJson, snapshots[i]!.rawToolsJson);
    if (drift) {
      if (drift.reordered) {
        deterministicOrder = false;
        reorderedPreview = drift.reorderedPreview;
      }
      if (
        drift.addedTools.length > 0 ||
        drift.removedTools.length > 0 ||
        drift.modifiedTools.length > 0
      ) {
        schemaStable = false;
      }
    }
  }

  const opusCost = estimate20TurnOverhead(totalTokens, "claude-opus-4-6");
  const sonnetCost = estimate20TurnOverhead(totalTokens, "claude-sonnet-4-6");
  const topTools = [...toolStats].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 3);
  const durationMs = snapshots.reduce((sum, s) => sum + s.durationMs, 0);

  return {
    name: spec.name,
    source: spec.source,
    commandPreview: [spec.command, ...spec.args].join(" "),
    status: "ok",
    serverInfo: first.serverInfo,
    toolCount: first.tools.length,
    totalTokens,
    toolsTokens,
    descriptionTokens,
    inputSchemaTokens,
    outputSchemaTokens,
    instructionsTokens,
    outputSchemaSharePct,
    topTools,
    runsCompleted: snapshots.length,
    deterministicOrder,
    schemaStable,
    ...(reorderedPreview ? { reorderedPreview } : {}),
    opus20TurnWarmUsd: opusCost.warmUsd,
    opus20TurnBrokenOrderUsd: opusCost.brokenOrderUsd,
    sonnet20TurnWarmUsd: sonnetCost.warmUsd,
    sonnet20TurnBrokenOrderUsd: sonnetCost.brokenOrderUsd,
    durationMs
  };
}

export async function auditMcpServers(options?: McpAuditOptions): Promise<McpAuditReport> {
  const runsPerServer = Math.max(1, Math.min(5, Math.floor(options?.runs ?? 2)));
  const timeoutMs = options?.timeoutMs ?? 25_000;

  const specs =
    options?.servers && options.servers.length > 0
      ? options.servers
      : discoverMcpConfigServers({
          configPath: options?.configPath,
          cwd: options?.cwd,
          homeDir: options?.homeDir
        });

  const results: McpServerAuditResult[] = [];

  for (const spec of specs) {
    const snapshots: McpProbeSnapshot[] = [];
    let lastError: string | undefined;
    const startedAt = Date.now();

    for (let r = 0; r < runsPerServer; r += 1) {
      try {
        const snap = await probeStdioMcpServer(spec, { timeoutMs });
        snapshots.push(snap);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        break;
      }
    }

    if (snapshots.length === 0) {
      results.push({
        name: spec.name,
        source: spec.source,
        commandPreview: [spec.command, ...spec.args].join(" "),
        status: "error",
        error: lastError ?? "Unknown MCP probe failure",
        toolCount: 0,
        totalTokens: 0,
        toolsTokens: 0,
        descriptionTokens: 0,
        inputSchemaTokens: 0,
        outputSchemaTokens: 0,
        instructionsTokens: 0,
        outputSchemaSharePct: 0,
        topTools: [],
        runsCompleted: 0,
        deterministicOrder: true,
        schemaStable: true,
        opus20TurnWarmUsd: 0,
        opus20TurnBrokenOrderUsd: 0,
        sonnet20TurnWarmUsd: 0,
        sonnet20TurnBrokenOrderUsd: 0,
        durationMs: Date.now() - startedAt
      });
    } else {
      results.push(computeServerStats(spec, snapshots));
    }
  }

  results.sort((a, b) => b.totalTokens - a.totalTokens);

  const succeeded = results.filter((r) => r.status === "ok");
  const totalTools = succeeded.reduce((sum, r) => sum + r.toolCount, 0);
  const totalTokensPerTurn = succeeded.reduce((sum, r) => sum + r.totalTokens, 0);
  const totalOutputSchemaTokens = succeeded.reduce((sum, r) => sum + r.outputSchemaTokens, 0);
  const outputSchemaSharePct =
    totalTokensPerTurn > 0
      ? Math.round((totalOutputSchemaTokens / totalTokensPerTurn) * 1000) / 10
      : 0;
  const unstableOrderCount = succeeded.filter(
    (r) => !r.deterministicOrder || !r.schemaStable
  ).length;

  const opusTotals = estimate20TurnOverhead(totalTokensPerTurn, "claude-opus-4-6");
  const sonnetTotals = estimate20TurnOverhead(totalTokensPerTurn, "claude-sonnet-4-6");

  return {
    generatedAt: new Date().toISOString(),
    auditorVersion: AGENTSHUNT_VERSION,
    runsPerServer,
    serversAudited: results.length,
    serversSucceeded: succeeded.length,
    serversFailed: results.length - succeeded.length,
    unstableOrderCount,
    totalTools,
    totalTokensPerTurn,
    totalOutputSchemaTokens,
    outputSchemaSharePct,
    opus20TurnWarmUsd: opusTotals.warmUsd,
    opus20TurnBrokenOrderUsd: opusTotals.brokenOrderUsd,
    sonnet20TurnWarmUsd: sonnetTotals.warmUsd,
    sonnet20TurnBrokenOrderUsd: sonnetTotals.brokenOrderUsd,
    servers: results
  };
}

export function formatMcpAuditTerminal(report: McpAuditReport): string {
  const lines: string[] = [
    "",
    "  AgentShunt MCP Server Token Tax and Schema Stability Audit",
    `  Audited ${report.serversAudited} MCP server(s) (${report.runsPerServer} probe run(s) per server)`,
    ""
  ];

  if (report.serversAudited === 0) {
    lines.push(
      "  No stdio MCP servers found in .mcp.json, ~/.claude.json, or claude_desktop_config.json.",
      "  Audit any server directly: npx agentshunt mcp-audit --server memory -- npx -y @modelcontextprotocol/server-memory",
      "  GitHub & updates: https://github.com/Smartkamel/agentshunt",
      ""
    );
    return lines.join("\n");
  }

  lines.push(
    `  Servers Responded:         ${report.serversSucceeded} of ${report.serversAudited}`,
    `  Total Tools Loaded:        ${report.totalTools}`,
    `  Schema Token Tax per Turn: ${report.totalTokensPerTurn.toLocaleString()} tokens (outputSchema share: ${report.outputSchemaSharePct}%)`,
    `  20 Turn Overhead (Opus):   $${report.opus20TurnWarmUsd.toFixed(4)} warm cached vs $${report.opus20TurnBrokenOrderUsd.toFixed(4)} if order drifts`,
    `  20 Turn Overhead (Sonnet): $${report.sonnet20TurnWarmUsd.toFixed(4)} warm cached vs $${report.sonnet20TurnBrokenOrderUsd.toFixed(4)} if order drifts`,
    `  Order or Schema Drift:     ${report.unstableOrderCount} server(s)`,
    ""
  );

  lines.push("  Per Server Breakdown:");
  for (const s of report.servers) {
    if (s.status === "error") {
      lines.push(`    [ERROR] ${s.name}: ${s.error}`);
      continue;
    }
    const orderTag = !s.deterministicOrder
      ? "ORDER DRIFT"
      : !s.schemaStable
        ? "SCHEMA DRIFT"
        : "ORDER OK";
    const infoLabel = s.serverInfo ? ` (${s.serverInfo.name}@${s.serverInfo.version})` : "";
    lines.push(
      `    [${orderTag}] ${s.name}${infoLabel}: ${s.toolCount} tool(s) | ${s.totalTokens.toLocaleString()} tok/turn | outputSchema ${s.outputSchemaSharePct}% | Opus 20t: $${s.opus20TurnWarmUsd.toFixed(4)} warm`
    );
    if (s.reorderedPreview) {
      lines.push(`              reordered across spawns: ${s.reorderedPreview}`);
    }
    if (s.topTools.length > 0) {
      const topSummary = s.topTools
        .map((t) => `${t.name} (${t.totalTokens.toLocaleString()} tok)`)
        .join(", ");
      lines.push(`              heaviest tools: ${topSummary}`);
    }
  }

  lines.push(
    "",
    "  GitHub & updates: https://github.com/Smartkamel/agentshunt",
    ""
  );
  return lines.join("\n");
}
