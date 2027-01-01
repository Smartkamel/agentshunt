import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { calculateCost, lookupModelPricing, roundUsd } from "./pricing.js";
import type { RedactionEvent, TokenUsage } from "./types.js";
import {
  computeCategoryRotationTriage,
  SecretVault,
  type JwtExpiryBreakdown,
  type RotationPriority
} from "./vault.js";
export { renderAuditReportHtml } from "./html-report.js";
export type { HtmlReportOptions } from "./html-report.js";

export type AuditSourceKind = "claude-code" | "agentshunt" | "codex" | "generic";

export type CacheWasteKind = "idle_expiry" | "prefix_break" | "tail_break";

export interface AuditCacheIncident {
  kind: CacheWasteKind;
  breakDepth?: "head" | "tail";
  previousCacheReadTokens?: number;
  sessionLabel: string;
  filePath: string;
  turnIndex: number;
  model: string;
  idleMinutes: number | null;
  reloadedTokens: number;
  wastedUsd: number;
  reason: string;
}

export interface AuditLoopIncident {
  sessionLabel: string;
  filePath: string;
  toolName: string;
  repeats: number;
}

export interface AuditSecretSummary {
  category: string;
  label: string;
  occurrences: number;
  distinctSecrets: number;
  rotationPriority: RotationPriority;
  jwtBreakdown?: JwtExpiryBreakdown;
  sampleMasked: string;
}

export interface AuditSessionResult {
  filePath: string;
  label: string;
  source: AuditSourceKind;
  turns: number;
  totalUsd: number;
  savedByCacheUsd: number;
  wastedOnCacheUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRatio: number;
  idleExpiryCount: number;
  prefixBreakCount: number;
  tailBreakCount: number;
  loopCount: number;
  secretFindings: number;
}

export interface AuditReport {
  scannedFiles: number;
  sessionsWithUsage: number;
  totalTurns: number;
  totalUsd: number;
  savedByCacheUsd: number;
  wastedOnCacheUsd: number;
  idleExpiryCount: number;
  idleExpiryWastedUsd: number;
  prefixBreakCount: number;
  prefixBreakWastedUsd: number;
  tailBreakCount: number;
  tailBreakWastedUsd: number;
  overallCacheHitRatio: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  loopIncidents: AuditLoopIncident[];
  secretSummaries: AuditSecretSummary[];
  cacheIncidents: AuditCacheIncident[];
  sessions: AuditSessionResult[];
}

export interface AuditOptions {
  homeDir?: string;
  days?: number;
  idleThresholdMinutes?: number;
  minColdReloadTokens?: number;
}

interface ParsedLogTurn {
  timestampMs: number | null;
  model: string;
  usage: TokenUsage;
  explicitCacheBroken?: boolean;
  explicitPenaltyUsd?: number;
  explicitReason?: string;
  toolCalls: Array<{ name: string; sig: string }>;
}

function shortSig(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1_000_000_000_000 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function collectJsonlFiles(
  dir: string,
  maxDepth: number,
  cutoffMs: number | null,
  out: string[],
  depth = 0
): void {
  if (depth > maxDepth || !fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, maxDepth, cutoffMs, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      if (cutoffMs !== null) {
        try {
          const stat = fs.statSync(full);
          if (stat.mtimeMs < cutoffMs) continue;
        } catch {
          continue;
        }
      }
      out.push(full);
    }
  }
}

export function discoverDefaultLogFiles(options?: {
  homeDir?: string;
  days?: number;
}): string[] {
  const home = options?.homeDir ?? os.homedir();
  const days = options?.days ?? 14;
  const cutoffMs = days > 0 ? Date.now() - days * 86_400_000 : null;
  const roots = [
    path.join(home, ".claude", "projects"),
    path.join(home, ".codex", "sessions"),
    path.join(home, ".agentshunt", "sessions")
  ];
  const files: string[] = [];
  for (const root of roots) {
    collectJsonlFiles(root, 4, cutoffMs, files);
  }
  return files;
}

function detectSourceKind(filePath: string, sampleObj: Record<string, unknown> | null): AuditSourceKind {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/.claude/")) return "claude-code";
  if (normalized.includes("/.agentshunt/")) return "agentshunt";
  if (normalized.includes("/.codex/")) return "codex";
  if (sampleObj && (sampleObj["_meta"] === true || typeof sampleObj["turnNumber"] === "number")) {
    return "agentshunt";
  }
  if (sampleObj && typeof sampleObj["sessionId"] === "string" && sampleObj["message"]) {
    return "claude-code";
  }
  return "generic";
}

function extractToolCallsFromContent(content: unknown): Array<{ name: string; sig: string }> {
  const calls: Array<{ name: string; sig: string }> = [];
  if (!Array.isArray(content)) return calls;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b["type"] === "tool_use" && typeof b["name"] === "string") {
      const argsStr = JSON.stringify(b["input"] ?? {});
      calls.push({ name: b["name"], sig: `${b["name"]}:${shortSig(argsStr)}` });
    }
  }
  return calls;
}

function estimateReloadWasteUsd(
  model: string,
  inputTokens: number,
  cacheWriteTokens: number
): number {
  const { pricing } = lookupModelPricing(model);
  const inputDelta = Math.max(0, pricing.inputPerMillion - pricing.cacheReadPerMillion);
  const writeDelta = Math.max(0, pricing.cacheWritePerMillion - pricing.cacheReadPerMillion);
  const waste =
    (inputTokens / 1_000_000) * inputDelta +
    (cacheWriteTokens / 1_000_000) * writeDelta;
  return roundUsd(waste);
}

const FAST_SECRET_HINTS = [
  "PRIVATE KEY-----",
  "sk-ant-",
  "sk-",
  "sk_live_",
  "sk_test_",
  "rk_live_",
  "rk_test_",
  "AKIA",
  "ghp_",
  "github_pat_",
  "gho_",
  "xox",
  "AIza",
  "://",
  "eyJ"
];

export function mightContainSecret(line: string): boolean {
  for (const hint of FAST_SECRET_HINTS) {
    if (line.includes(hint)) return true;
  }
  return false;
}

function parseSessionTurns(content: string, sharedVault?: SecretVault): {
  label: string | null;
  sampleObj: Record<string, unknown> | null;
  turns: ParsedLogTurn[];
  secretEvents: RedactionEvent[];
} {
  const lines = content.split(/\r?\n/);
  let label: string | null = null;
  let sampleObj: Record<string, unknown> | null = null;
  const turns: ParsedLogTurn[] = [];
  const claudeByMessageId = new Map<string, ParsedLogTurn>();
  const claudeOrder: string[] = [];

  const vault = sharedVault ?? new SecretVault();
  const secretMap = new Map<string, RedactionEvent>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Fast path: skip regex allocation on lines without any secret prefix hint (or huge base64 blobs)
    if (trimmed.length <= 200_000 && mightContainSecret(trimmed)) {
      vault.redactString(trimmed, { redactEnv: false, redactPatterns: true }, secretMap);
    }

    // Fast path: skip JSON.parse on giant lines that cannot contain token usage metadata
    if (
      !trimmed.includes("\"usage\"") &&
      !trimmed.includes("\"_meta\"") &&
      !trimmed.includes("\"turnNumber\"")
    ) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (!sampleObj) sampleObj = obj;

    if (obj["_meta"] === true) {
      if (typeof obj["label"] === "string" && obj["label"]) {
        label = obj["label"];
      }
      continue;
    }

    // 1. AgentShunt native TurnRecord line
    if (
      typeof obj["turnNumber"] === "number" &&
      obj["usage"] &&
      typeof obj["usage"] === "object"
    ) {
      const u = obj["usage"] as Record<string, unknown>;
      const inputTokens = Number(u["inputTokens"] ?? 0) || 0;
      const outputTokens = Number(u["outputTokens"] ?? 0) || 0;
      const cacheReadTokens = Number(u["cacheReadTokens"] ?? 0) || 0;
      const cacheWriteTokens = Number(u["cacheWriteTokens"] ?? 0) || 0;
      const reasoningTokens = Number(u["reasoningTokens"] ?? 0) || 0;
      const totalTokens =
        Number(u["totalTokens"] ?? 0) ||
        inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

      const ctxDiff = obj["contextDiff"] as Record<string, unknown> | undefined;
      const cacheDiag = ctxDiff?.["cacheDiagnosis"] as Record<string, unknown> | undefined;
      const explicitCacheBroken = cacheDiag?.["status"] === "cache_broken";
      const explicitPenaltyUsd =
        typeof cacheDiag?.["estimatedPenaltyUsd"] === "number"
          ? cacheDiag["estimatedPenaltyUsd"]
          : undefined;
      const explicitReason =
        typeof cacheDiag?.["reason"] === "string" ? cacheDiag["reason"] : undefined;

      const respCalls = Array.isArray(obj["responseToolCalls"])
        ? (obj["responseToolCalls"] as Array<Record<string, unknown>>)
            .filter((tc) => typeof tc?.["name"] === "string")
            .map((tc) => ({
              name: String(tc["name"]),
              sig: `${tc["name"]}:${String(tc["argumentsHash"] ?? shortSig(String(tc["rawArguments"] ?? "")))}`
            }))
        : [];

      turns.push({
        timestampMs: parseTimestampMs(obj["timestamp"]),
        model: typeof obj["model"] === "string" ? obj["model"] : "unknown",
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          totalTokens
        },
        explicitCacheBroken,
        explicitPenaltyUsd,
        explicitReason,
        toolCalls: respCalls
      });
      continue;
    }

    // 2. Claude Code JSONL transcript entry: { type: "assistant", timestamp, message: { id, model, usage, content } }
    const msg = obj["message"] as Record<string, unknown> | undefined;
    if (msg && typeof msg === "object" && msg["usage"] && typeof msg["usage"] === "object") {
      const u = msg["usage"] as Record<string, unknown>;
      const inputTokens = Number(u["input_tokens"] ?? 0) || 0;
      const outputTokens = Number(u["output_tokens"] ?? 0) || 0;
      const cacheReadTokens = Number(u["cache_read_input_tokens"] ?? 0) || 0;
      const cacheWriteTokens = Number(u["cache_creation_input_tokens"] ?? 0) || 0;
      const totalTokens =
        inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      if (totalTokens <= 0) continue;

      const turn: ParsedLogTurn = {
        timestampMs: parseTimestampMs(obj["timestamp"]),
        model: typeof msg["model"] === "string" ? msg["model"] : "claude-sonnet-4-6",
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens: 0,
          totalTokens
        },
        toolCalls: extractToolCallsFromContent(msg["content"])
      };

      const msgId =
        typeof msg["id"] === "string" && msg["id"]
          ? msg["id"]
          : typeof obj["requestId"] === "string" && obj["requestId"]
            ? obj["requestId"]
            : null;

      if (msgId) {
        const existing = claudeByMessageId.get(msgId);
        if (!existing) {
          claudeOrder.push(msgId);
          claudeByMessageId.set(msgId, turn);
        } else {
          // Keep final streamed usage (highest outputTokens / merged tool calls)
          const mergedTools =
            turn.toolCalls.length > 0 ? turn.toolCalls : existing.toolCalls;
          if (turn.usage.outputTokens >= existing.usage.outputTokens) {
            claudeByMessageId.set(msgId, { ...turn, toolCalls: mergedTools });
          } else {
            existing.toolCalls = mergedTools;
          }
        }
      } else {
        turns.push(turn);
      }
      continue;
    }

    // 3. Codex / generic OpenAI JSONL usage entry
    const topUsage = obj["usage"] as Record<string, unknown> | undefined;
    if (topUsage && typeof topUsage === "object") {
      const promptTokens =
        Number(topUsage["prompt_tokens"] ?? topUsage["input_tokens"] ?? 0) || 0;
      const outputTokens =
        Number(topUsage["completion_tokens"] ?? topUsage["output_tokens"] ?? 0) || 0;
      const details = (topUsage["prompt_tokens_details"] ??
        topUsage["input_tokens_details"]) as Record<string, unknown> | undefined;
      const cacheReadTokens = Number(details?.["cached_tokens"] ?? 0) || 0;
      const inputTokens = Math.max(0, promptTokens - cacheReadTokens);
      const totalTokens = inputTokens + cacheReadTokens + outputTokens;
      if (totalTokens <= 0) continue;

      turns.push({
        timestampMs: parseTimestampMs(obj["timestamp"] ?? obj["created"]),
        model: typeof obj["model"] === "string" ? obj["model"] : "gpt-5",
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens
        },
        toolCalls: []
      });
    }
  }

  for (const id of claudeOrder) {
    const t = claudeByMessageId.get(id);
    if (t) turns.push(t);
  }

  return {
    label,
    sampleObj,
    turns,
    secretEvents: Array.from(secretMap.values())
  };
}

export function auditSessionFile(
  filePath: string,
  options?: {
    idleThresholdMinutes?: number;
    minColdReloadTokens?: number;
    vault?: SecretVault;
  }
): {
  session: AuditSessionResult;
  cacheIncidents: AuditCacheIncident[];
  loopIncidents: AuditLoopIncident[];
  secretEvents: RedactionEvent[];
} {
  const idleThresholdMs = (options?.idleThresholdMinutes ?? 5) * 60_000;
  const minColdReloadTokens = options?.minColdReloadTokens ?? 4_000;

  let content = "";
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    content = "";
  }

  const parsed = parseSessionTurns(content, options?.vault);
  const source = detectSourceKind(filePath, parsed.sampleObj);
  const label =
    parsed.label ??
    `${path.basename(path.dirname(filePath))}/${path.basename(filePath, ".jsonl")}`;

  let totalUsd = 0;
  let savedByCacheUsd = 0;
  let wastedOnCacheUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let idleExpiryCount = 0;
  let prefixBreakCount = 0;
  let tailBreakCount = 0;

  const cacheIncidents: AuditCacheIncident[] = [];
  const loopIncidents: AuditLoopIncident[] = [];

  let prevTurn: ParsedLogTurn | null = null;
  let prevPromptTokens = 0;
  let prevCacheReadTokens = 0;
  let lastToolSig: string | null = null;
  let lastToolName = "";
  let toolStreak = 0;

  parsed.turns.forEach((turn, idx) => {
    const cost = calculateCost(turn.model, turn.usage);
    totalUsd += cost.totalUsd;
    savedByCacheUsd += cost.savedByCacheUsd;
    inputTokens += turn.usage.inputTokens;
    outputTokens += turn.usage.outputTokens;
    cacheReadTokens += turn.usage.cacheReadTokens;
    cacheWriteTokens += turn.usage.cacheWriteTokens;

    const currPromptTokens =
      turn.usage.inputTokens + turn.usage.cacheReadTokens + turn.usage.cacheWriteTokens;
    const coldReloadTokens = turn.usage.inputTokens + turn.usage.cacheWriteTokens;

    if (turn.explicitCacheBroken) {
      const wasted =
        turn.explicitPenaltyUsd && turn.explicitPenaltyUsd > 0
          ? turn.explicitPenaltyUsd
          : estimateReloadWasteUsd(turn.model, turn.usage.inputTokens, turn.usage.cacheWriteTokens);
      prefixBreakCount += 1;
      wastedOnCacheUsd += wasted;
      cacheIncidents.push({
        kind: "prefix_break",
        breakDepth: "head",
        sessionLabel: label,
        filePath,
        turnIndex: idx + 1,
        model: turn.model,
        idleMinutes: null,
        reloadedTokens: coldReloadTokens,
        wastedUsd: roundUsd(wasted),
        reason: turn.explicitReason ?? "Prompt cache prefix broke between turns."
      });
    } else if (
      prevTurn &&
      prevPromptTokens >= minColdReloadTokens &&
      turn.usage.cacheReadTokens === 0 &&
      coldReloadTokens >= minColdReloadTokens
    ) {
      const gapMs =
        turn.timestampMs !== null && prevTurn.timestampMs !== null
          ? Math.max(0, turn.timestampMs - prevTurn.timestampMs)
          : null;
      const wasted = estimateReloadWasteUsd(
        turn.model,
        turn.usage.inputTokens,
        turn.usage.cacheWriteTokens
      );

      if (gapMs !== null && gapMs >= idleThresholdMs) {
        const idleMinutes = Math.round((gapMs / 60_000) * 10) / 10;
        idleExpiryCount += 1;
        wastedOnCacheUsd += wasted;
        cacheIncidents.push({
          kind: "idle_expiry",
          breakDepth: "head",
          sessionLabel: label,
          filePath,
          turnIndex: idx + 1,
          model: turn.model,
          idleMinutes,
          reloadedTokens: coldReloadTokens,
          wastedUsd: roundUsd(wasted),
          reason: `Cache expired after ${idleMinutes}m idle break (${coldReloadTokens.toLocaleString()} tokens reloaded cold).`
        });
      } else {
        prefixBreakCount += 1;
        wastedOnCacheUsd += wasted;
        cacheIncidents.push({
          kind: "prefix_break",
          breakDepth: "head",
          sessionLabel: label,
          filePath,
          turnIndex: idx + 1,
          model: turn.model,
          idleMinutes: gapMs !== null ? Math.round((gapMs / 60_000) * 10) / 10 : null,
          reloadedTokens: coldReloadTokens,
          wastedUsd: roundUsd(wasted),
          reason: `Head zero read cache break: active session dropped to 0 cache read tokens (${coldReloadTokens.toLocaleString()} tokens reprocessed).`
        });
      }
    } else if (
      prevTurn &&
      prevCacheReadTokens >= minColdReloadTokens &&
      turn.usage.cacheReadTokens > 0 &&
      turn.usage.cacheReadTokens <= Math.floor(prevCacheReadTokens * 0.65) &&
      coldReloadTokens >= minColdReloadTokens
    ) {
      const gapMs =
        turn.timestampMs !== null && prevTurn.timestampMs !== null
          ? Math.max(0, turn.timestampMs - prevTurn.timestampMs)
          : null;
      if (gapMs === null || gapMs < idleThresholdMs) {
        const wasted = estimateReloadWasteUsd(
          turn.model,
          turn.usage.inputTokens,
          turn.usage.cacheWriteTokens
        );
        tailBreakCount += 1;
        wastedOnCacheUsd += wasted;
        cacheIncidents.push({
          kind: "tail_break",
          breakDepth: "tail",
          previousCacheReadTokens: prevCacheReadTokens,
          sessionLabel: label,
          filePath,
          turnIndex: idx + 1,
          model: turn.model,
          idleMinutes: gapMs !== null ? Math.round((gapMs / 60_000) * 10) / 10 : null,
          reloadedTokens: coldReloadTokens,
          wastedUsd: roundUsd(wasted),
          reason: `Partial tail cache drop: cached prefix shrank from ${prevCacheReadTokens.toLocaleString()} to ${turn.usage.cacheReadTokens.toLocaleString()} tokens (${coldReloadTokens.toLocaleString()} tokens reprocessed while head stayed cached).`
        });
      }
    }

    // Track repeated identical tool calls
    if (turn.toolCalls.length > 0) {
      const latest = turn.toolCalls[turn.toolCalls.length - 1]!;
      if (latest.sig === lastToolSig) {
        toolStreak += 1;
      } else {
        if (toolStreak >= 3) {
          loopIncidents.push({
            sessionLabel: label,
            filePath,
            toolName: lastToolName,
            repeats: toolStreak
          });
        }
        lastToolSig = latest.sig;
        lastToolName = latest.name;
        toolStreak = 1;
      }
    }

    prevTurn = turn;
    prevPromptTokens = currPromptTokens;
    prevCacheReadTokens = turn.usage.cacheReadTokens;
  });

  if (toolStreak >= 3) {
    loopIncidents.push({
      sessionLabel: label,
      filePath,
      toolName: lastToolName,
      repeats: toolStreak
    });
  }

  const totalPrompt = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRatio =
    totalPrompt > 0 ? Math.round((cacheReadTokens / totalPrompt) * 1000) / 1000 : 0;
  const secretFindings = parsed.secretEvents.reduce((sum, e) => sum + e.outboundCount, 0);

  return {
    session: {
      filePath,
      label,
      source,
      turns: parsed.turns.length,
      totalUsd: roundUsd(totalUsd),
      savedByCacheUsd: roundUsd(savedByCacheUsd),
      wastedOnCacheUsd: roundUsd(wastedOnCacheUsd),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRatio,
      idleExpiryCount,
      prefixBreakCount,
      tailBreakCount,
      loopCount: loopIncidents.length,
      secretFindings
    },
    cacheIncidents,
    loopIncidents,
    secretEvents: parsed.secretEvents
  };
}

export function auditLogs(
  targetPath?: string,
  options?: AuditOptions
): AuditReport {
  let files: string[] = [];
  if (targetPath) {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Audit path not found: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      files = [resolved];
    } else {
      const cutoffMs =
        options?.days && options.days > 0
          ? Date.now() - options.days * 86_400_000
          : null;
      collectJsonlFiles(resolved, 5, cutoffMs, files);
    }
  } else {
    files = discoverDefaultLogFiles({
      homeDir: options?.homeDir,
      days: options?.days ?? 14
    });
  }

  const sessions: AuditSessionResult[] = [];
  const allCacheIncidents: AuditCacheIncident[] = [];
  const allLoops: AuditLoopIncident[] = [];
  const sharedVault = new SecretVault();
  const secretByCategory = new Map<
    string,
    {
      category: string;
      label: string;
      occurrences: number;
      placeholdersSet: Set<string>;
      rawValuesSet: Set<string>;
      sampleMasked: string;
    }
  >();

  let totalTurns = 0;
  let totalUsd = 0;
  let savedByCacheUsd = 0;
  let wastedOnCacheUsd = 0;
  let idleExpiryCount = 0;
  let idleExpiryWastedUsd = 0;
  let prefixBreakCount = 0;
  let prefixBreakWastedUsd = 0;
  let tailBreakCount = 0;
  let tailBreakWastedUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;

  for (const file of files) {
    const res = auditSessionFile(file, {
      idleThresholdMinutes: options?.idleThresholdMinutes,
      minColdReloadTokens: options?.minColdReloadTokens,
      vault: sharedVault
    });
    if (res.session.turns > 0) {
      sessions.push(res.session);
    }
    totalTurns += res.session.turns;
    totalUsd += res.session.totalUsd;
    savedByCacheUsd += res.session.savedByCacheUsd;
    wastedOnCacheUsd += res.session.wastedOnCacheUsd;
    idleExpiryCount += res.session.idleExpiryCount;
    prefixBreakCount += res.session.prefixBreakCount;
    tailBreakCount += res.session.tailBreakCount;
    totalInputTokens += res.session.inputTokens;
    totalOutputTokens += res.session.outputTokens;
    totalCacheReadTokens += res.session.cacheReadTokens;
    totalCacheWriteTokens += res.session.cacheWriteTokens;

    for (const inc of res.cacheIncidents) {
      allCacheIncidents.push(inc);
      if (inc.kind === "idle_expiry") idleExpiryWastedUsd += inc.wastedUsd;
      else if (inc.kind === "tail_break") tailBreakWastedUsd += inc.wastedUsd;
      else prefixBreakWastedUsd += inc.wastedUsd;
    }
    allLoops.push(...res.loopIncidents);

    for (const ev of res.secretEvents) {
      const rawValue = sharedVault.getRawValueForPlaceholder(ev.placeholder);
      const existing = secretByCategory.get(ev.category);
      if (existing) {
        existing.occurrences += ev.outboundCount;
        existing.placeholdersSet.add(ev.placeholder);
        if (rawValue) existing.rawValuesSet.add(rawValue);
      } else {
        secretByCategory.set(ev.category, {
          category: ev.category,
          label: ev.label,
          occurrences: ev.outboundCount,
          placeholdersSet: new Set([ev.placeholder]),
          rawValuesSet: new Set(rawValue ? [rawValue] : []),
          sampleMasked: ev.maskedPreview
        });
      }
    }
  }

  allCacheIncidents.sort((a, b) => b.wastedUsd - a.wastedUsd);
  sessions.sort((a, b) => b.totalUsd - a.totalUsd);

  const totalPrompt = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens;
  const overallCacheHitRatio =
    totalPrompt > 0 ? Math.round((totalCacheReadTokens / totalPrompt) * 1000) / 1000 : 0;

  const secretSummaries: AuditSecretSummary[] = Array.from(secretByCategory.values())
    .map((entry) => {
      const triage = computeCategoryRotationTriage(entry.category, entry.rawValuesSet);
      return {
        category: entry.category,
        label: entry.label,
        occurrences: entry.occurrences,
        distinctSecrets: entry.placeholdersSet.size,
        rotationPriority: triage.rotationPriority,
        ...(triage.jwtBreakdown ? { jwtBreakdown: triage.jwtBreakdown } : {}),
        sampleMasked: entry.sampleMasked
      };
    })
    .sort((a, b) => b.occurrences - a.occurrences);

  return {
    scannedFiles: files.length,
    sessionsWithUsage: sessions.length,
    totalTurns,
    totalUsd: roundUsd(totalUsd),
    savedByCacheUsd: roundUsd(savedByCacheUsd),
    wastedOnCacheUsd: roundUsd(wastedOnCacheUsd),
    idleExpiryCount,
    idleExpiryWastedUsd: roundUsd(idleExpiryWastedUsd),
    prefixBreakCount,
    prefixBreakWastedUsd: roundUsd(prefixBreakWastedUsd),
    tailBreakCount,
    tailBreakWastedUsd: roundUsd(tailBreakWastedUsd),
    overallCacheHitRatio,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    loopIncidents: allLoops,
    secretSummaries,
    cacheIncidents: allCacheIncidents,
    sessions
  };
}

export function formatAuditReportTerminal(
  report: AuditReport,
  options?: { top?: number }
): string {
  const top = options?.top ?? 5;
  const lines: string[] = [
    "",
    "  AgentShunt Offline Session Audit",
    `  Scanned ${report.scannedFiles} log files (${report.sessionsWithUsage} sessions with token usage, ${report.totalTurns} turns)`,
    ""
  ];

  if (report.sessionsWithUsage === 0) {
    lines.push(
      "  No Claude Code, Codex, or AgentShunt JSONL transcripts found.",
      "  Pass a custom log path: npx agentshunt audit ./path/to/session.jsonl",
      "  Or test live capture right now: npx agentshunt demo",
      ""
    );
    return lines.join("\n");
  }

  const pct = (report.overallCacheHitRatio * 100).toFixed(1);
  lines.push(
    `  Estimated Spend:        $${report.totalUsd.toFixed(4)}`,
    `  Saved by Prompt Cache:  $${report.savedByCacheUsd.toFixed(4)} (${pct}% prompt cache hit rate)`,
    `  Wasted on Cache Breaks: $${report.wastedOnCacheUsd.toFixed(4)}`,
    `    Idle TTL expiries:    ${report.idleExpiryCount} ($${report.idleExpiryWastedUsd.toFixed(4)})`,
    `    Head zero read breaks:${report.prefixBreakCount} ($${report.prefixBreakWastedUsd.toFixed(4)})`,
    `    Tail partial drops:   ${report.tailBreakCount} ($${report.tailBreakWastedUsd.toFixed(4)})`,
    `  Repeated Tool Loops:    ${report.loopIncidents.length}`,
    `  Unredacted Secret Hits: ${report.secretSummaries.reduce((s, x) => s + x.occurrences, 0)}`,
    ""
  );

  if (report.cacheIncidents.length > 0) {
    lines.push(`  Top Cache Cold Reloads & Breaks (showing ${Math.min(top, report.cacheIncidents.length)} of ${report.cacheIncidents.length}):`);
    for (const inc of report.cacheIncidents.slice(0, top)) {
      const tag =
        inc.kind === "idle_expiry"
          ? "IDLE"
          : inc.kind === "tail_break"
            ? "TAIL"
            : "BREAK";
      lines.push(
        `    [${tag}] $${inc.wastedUsd.toFixed(4)} wasted | ${inc.reloadedTokens.toLocaleString()} tok | turn #${inc.turnIndex} (${inc.sessionLabel})`
      );
      lines.push(`            ${inc.reason}`);
    }
    lines.push("");
  }

  if (report.loopIncidents.length > 0) {
    lines.push(`  Runaway Tool Loops Found (${report.loopIncidents.length}):`);
    for (const lp of report.loopIncidents.slice(0, top)) {
      lines.push(
        `    [LOOP] ${lp.toolName} called ${lp.repeats}x identically in ${lp.sessionLabel}`
      );
    }
    lines.push("");
  }

  if (report.secretSummaries.length > 0) {
    lines.push("  Unredacted Secret Patterns Spotted in Local Logs (masked):");
    for (const sec of report.secretSummaries) {
      const priorityTag = sec.rotationPriority === "high" ? "ROTATE HIGH" : "ROTATE LOW";
      let jwtDetail = "";
      if (sec.jwtBreakdown) {
        const { expired, unexpired, noExp } = sec.jwtBreakdown;
        const parts = [`${expired} expired`, `${unexpired} unexpired`];
        if (noExp > 0) parts.push(`${noExp} without exp`);
        jwtDetail = ` (JWT exp: ${parts.join(", ")})`;
      }
      lines.push(
        `    [SECRET] ${sec.label} [${priorityTag}]: ${sec.occurrences} hit(s), ${sec.distinctSecrets} distinct${jwtDetail} (sample: ${sec.sampleMasked})`
      );
    }
    lines.push("");
  }

  lines.push(
    "  Next step: wrap live sessions with `npx agentshunt -- claude` to scrub secrets both ways and block loops before spend happens.",
    "  GitHub & updates: https://github.com/Smartkamel/agentshunt",
    ""
  );

  return lines.join("\n");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function padCell(label: string, val: string, width: number): string {
  const space = Math.max(1, width - label.length - val.length);
  return `  │  ${label}${" ".repeat(space)}${val}  │`;
}

/**
 * Formats a privacy safe terminal summary card with zero file paths, session IDs,
 * or secret previews so developers can screenshot and share their audit stats safely.
 */
export function formatAuditShareCard(report: AuditReport): string {
  const innerWidth = 54;
  const top = `  ┌${"─".repeat(innerWidth + 4)}┐`;
  const mid = `  ├${"─".repeat(innerWidth + 4)}┤`;
  const bot = `  └${"─".repeat(innerWidth + 4)}┘`;

  const pct = (report.overallCacheHitRatio * 100).toFixed(1) + "%";
  const secretCount = report.secretSummaries.reduce((sum, s) => sum + s.occurrences, 0);
  const cacheBreaks = report.idleExpiryCount + report.prefixBreakCount;

  const lines = [
    "",
    top,
    padCell("AgentShunt Session Audit", "privacy safe card", innerWidth),
    mid,
    padCell(
      "Sessions & Turns",
      `${report.sessionsWithUsage.toLocaleString()} sessions / ${report.totalTurns.toLocaleString()} turns`,
      innerWidth
    ),
    padCell("Estimated Spend", `$${report.totalUsd.toFixed(2)}`, innerWidth),
    padCell(
      "Saved by Prompt Cache",
      `$${report.savedByCacheUsd.toFixed(2)} (${pct} hit)`,
      innerWidth
    ),
    padCell(
      "Wasted on Cache Breaks",
      `$${report.wastedOnCacheUsd.toFixed(2)} (${cacheBreaks} events)`,
      innerWidth
    ),
    padCell("Repeated Tool Loops", `${report.loopIncidents.length} detected`, innerWidth),
    padCell("Unredacted Secret Hits", `${secretCount} spotted in logs`, innerWidth),
    mid,
    padCell("Run on your own logs:", "npx agentshunt audit --share", innerWidth),
    bot,
    ""
  ];

  return lines.join("\n");
}

/**
 * Renders a crisp dark mode 1200x630 SVG share card containing only aggregate
 * privacy safe audit metrics (zero paths, zero session IDs, zero secret strings).
 */
export function renderAuditShareSvg(report: AuditReport): string {
  const pct = (report.overallCacheHitRatio * 100).toFixed(1) + "%";
  const secretCount = report.secretSummaries.reduce((sum, s) => sum + s.occurrences, 0);
  const cacheBreaks = report.idleExpiryCount + report.prefixBreakCount;
  const sessionsLine = `${report.sessionsWithUsage.toLocaleString()} sessions · ${report.totalTurns.toLocaleString()} turns · ${report.scannedFiles.toLocaleString()} log files`;

  const totalPrompt =
    report.totalInputTokens + report.totalCacheReadTokens + report.totalCacheWriteTokens;
  const promptFormatted =
    totalPrompt >= 1_000_000_000
      ? `${(totalPrompt / 1_000_000_000).toFixed(2)}B`
      : `${(totalPrompt / 1_000_000).toFixed(1)}M`;
  const cards = [
    {
      x: 72,
      y: 230,
      label: "ESTIMATED SPEND",
      value: `$${report.totalUsd.toFixed(2)}`,
      sub: "API list rates",
      color: "#f8fafc"
    },
    {
      x: 422,
      y: 230,
      label: "SAVED BY PROMPT CACHE",
      value: `$${report.savedByCacheUsd.toFixed(2)}`,
      sub: `${pct} cache hit rate`,
      color: "#4ade80"
    },
    {
      x: 772,
      y: 230,
      label: "WASTED ON CACHE BREAKS",
      value: `$${report.wastedOnCacheUsd.toFixed(2)}`,
      sub: `${cacheBreaks} breaks (${report.idleExpiryCount} idle, ${report.prefixBreakCount} prefix)`,
      color: "#fbbf24"
    },
    {
      x: 72,
      y: 392,
      label: "REPEATED TOOL LOOPS",
      value: `${report.loopIncidents.length}`,
      sub: "3x+ identical tool retries",
      color: report.loopIncidents.length > 0 ? "#f87171" : "#4ade80"
    },
    {
      x: 422,
      y: 392,
      label: "UNREDACTED SECRET HITS",
      value: `${secretCount}`,
      sub: "patterns spotted in local logs",
      color: secretCount > 0 ? "#f87171" : "#4ade80"
    },
    {
      x: 772,
      y: 392,
      label: "PROMPT TOKENS PROCESSED",
      value: promptFormatted,
      sub: `${(report.totalOutputTokens / 1_000_000).toFixed(2)}M output tokens`,
      color: "#38bdf8"
    }
  ];

  const cardSvg = cards
    .map(
      (c) => `
  <rect x="${c.x}" y="${c.y}" width="328" height="136" rx="16" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
  <text x="${c.x + 24}" y="${c.y + 38}" fill="#94a3b8" font-size="14" font-weight="700" letter-spacing="1">${escapeXml(c.label)}</text>
  <text x="${c.x + 24}" y="${c.y + 88}" fill="${c.color}" font-size="40" font-weight="800">${escapeXml(c.value)}</text>
  <text x="${c.x + 24}" y="${c.y + 116}" fill="#94a3b8" font-size="15">${escapeXml(c.sub)}</text>`
    )
    .join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#070d1b" />
      <stop offset="100%" stop-color="#0f172a" />
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)" />
  <rect x="36" y="36" width="1128" height="558" rx="24" fill="#111827" stroke="#1f2937" stroke-width="2" />
  <g font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif">
    <rect x="72" y="72" width="272" height="32" rx="16" fill="#1e293b" stroke="#334155" />
    <text x="90" y="93" fill="#38bdf8" font-size="14" font-weight="700" letter-spacing="0.8">AGENTSHUNT SESSION AUDIT</text>
    <text x="72" y="156" fill="#f8fafc" font-size="44" font-weight="800">Local Coding Agent Cost &amp; Cache Report</text>
    <text x="72" y="192" fill="#94a3b8" font-size="20">${escapeXml(sessionsLine)}</text>
    ${cardSvg}
    <text x="72" y="566" fill="#94a3b8" font-size="16">Privacy safe card: zero paths, zero session IDs, zero secrets included</text>
    <text x="1100" y="566" text-anchor="end" fill="#38bdf8" font-size="17" font-weight="700" font-family="ui-monospace, Menlo, Consolas, monospace">npx agentshunt audit --share</text>
  </g>
</svg>
`;
}
