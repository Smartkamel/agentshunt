import type { RedactionEvent } from "./types.js";
import {
  auditLogs,
  formatAuditReportTerminal,
  formatAuditShareCard,
  type CacheWasteKind
} from "./audit.js";
import { detectToolSchemaDrift } from "./context-diff.js";
import { auditMcpServers, formatMcpAuditTerminal } from "./mcp-audit.js";
import { formatScrubReportTerminal, scrubLogs } from "./scrub.js";
import { SecretVault } from "./vault.js";
import { AGENTSHUNT_VERSION } from "./version.js";

export { AGENTSHUNT_VERSION };

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "audit_coding_sessions",
    description:
      "Audit local Claude Code, Codex, or AgentShunt JSONL transcripts offline for spend, prompt cache savings, cold reloads, repeated tool loops, and masked secret exposures.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Optional path to a specific JSONL transcript file or directory. Defaults to ~/.claude/projects, ~/.codex/sessions, and ~/.agentshunt/sessions."
        },
        days: {
          type: "number",
          description:
            "Scan log files modified within the last N days (default: 14). Pass 0 to scan all history."
        },
        top: {
          type: "number",
          description: "Maximum number of top incidents to include in the summary (default: 5)."
        },
        share: {
          type: "boolean",
          description: "Return a compact privacy safe share card instead of the full report."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "list_cache_breaks",
    description:
      "List prompt cache cold reloads and mid session prefix breaks from local coding agent JSONL logs, sorted by estimated wasted USD.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Optional path to a JSONL transcript file or log directory."
        },
        days: {
          type: "number",
          description: "Scan log files modified within the last N days (default: 14)."
        },
        limit: {
          type: "number",
          description: "Maximum number of cache incidents to return (default: 10)."
        },
        kind: {
          type: "string",
          enum: ["all", "idle_expiry", "prefix_break", "tail_break"],
          description: "Filter incidents by cache break kind (default: all)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "scan_text_secrets",
    description:
      "Scan arbitrary text for leaked API keys, tokens, database URLs, JWTs, or private keys and return masked findings plus a redacted copy.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Text snippet, log excerpt, or payload to scan for secret patterns."
        }
      },
      required: ["text"],
      additionalProperties: false
    }
  },
  {
    name: "check_mcp_schema_drift",
    description:
      "Compare two serialized tool definition arrays (Anthropic, OpenAI, Gemini, or MCP JSON) to detect pure tool reordering or schema edits that break prompt caching.",
    inputSchema: {
      type: "object",
      properties: {
        previousToolsJson: {
          type: "string",
          description: "JSON array string of tool definitions from the earlier turn."
        },
        currentToolsJson: {
          type: "string",
          description: "JSON array string of tool definitions from the current turn."
        }
      },
      required: ["previousToolsJson", "currentToolsJson"],
      additionalProperties: false
    }
  },
  {
    name: "scrub_coding_sessions",
    description:
      "Preview or copy scrub leaked secrets from local Claude Code, Codex, or AgentShunt JSONL transcripts offline. Runs in non destructive dry run mode by default, or writes sanitized copies plus scrub-manifest.json to outputDir without modifying originals.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Optional path to a specific JSONL transcript file or directory. Defaults to ~/.claude/projects, ~/.codex/sessions, and ~/.agentshunt/sessions."
        },
        days: {
          type: "number",
          description:
            "Scan log files modified within the last N days (default: 0 for all history)."
        },
        outputDir: {
          type: "string",
          description:
            "Optional output directory for copy mode. Writes sanitized copies and scrub-manifest.json there while leaving original transcripts untouched."
        },
        dirtyOnly: {
          type: "boolean",
          description:
            "When outputDir is set, copy only transcript files that contained secrets (default: false)."
        },
        loadEnv: {
          type: "boolean",
          description:
            "Also redact sensitive values loaded from local .env files in the working directory (default: false)."
        },
        privacy: {
          type: "boolean",
          description:
            "Omit file paths, session labels, and masked secret previews from the returned report (default: false)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "audit_mcp_servers",
    description:
      "Measure per turn tool schema token tax, outputSchema share, 20 turn prompt cache overhead, and deterministic tools/list ordering across configured local stdio MCP servers.",
    inputSchema: {
      type: "object",
      properties: {
        configPath: {
          type: "string",
          description:
            "Optional path to a specific MCP config JSON file (.mcp.json, ~/.claude.json, or claude_desktop_config.json)."
        },
        runs: {
          type: "number",
          description:
            "Number of repeated initialize plus tools/list probes per server to check ordering stability (default: 2)."
        },
        timeoutMs: {
          type: "number",
          description: "Per probe timeout in milliseconds (default: 20000)."
        }
      },
      additionalProperties: false
    }
  }
];

function makeError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message }
  };
}

function makeToolResult(payload: unknown, isError = false) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

function asOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`Parameter "${field}" must be a string.`);
  }
  return value;
}

function asOptionalNumber(value: unknown, field: string, min: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new TypeError(`Parameter "${field}" must be a finite number >= ${min}.`);
  }
  return value;
}

function asOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`Parameter "${field}" must be a boolean.`);
  }
  return value;
}

function callTool(
  name: string,
  args: Record<string, unknown>
): { ok: true; result: unknown } | { ok: false; code: number; message: string } {
  try {
    if (name === "audit_coding_sessions") {
      const targetPath = asOptionalString(args["path"], "path");
      const days = asOptionalNumber(args["days"], "days", 0) ?? 14;
      const top = Math.floor(asOptionalNumber(args["top"], "top", 1) ?? 5);
      const share = asOptionalBoolean(args["share"], "share") ?? false;

      let report;
      try {
        report = auditLogs(targetPath, { days });
      } catch (err) {
        return {
          ok: true,
          result: makeToolResult(
            err instanceof Error ? err.message : String(err),
            true
          )
        };
      }

      const formatted = share
        ? formatAuditShareCard(report)
        : formatAuditReportTerminal(report, { top });
      const summary = {
        scannedFiles: report.scannedFiles,
        sessionsWithUsage: report.sessionsWithUsage,
        totalTurns: report.totalTurns,
        totalUsd: report.totalUsd,
        savedByCacheUsd: report.savedByCacheUsd,
        wastedOnCacheUsd: report.wastedOnCacheUsd,
        idleExpiryCount: report.idleExpiryCount,
        prefixBreakCount: report.prefixBreakCount,
        tailBreakCount: report.tailBreakCount,
        overallCacheHitRatio: report.overallCacheHitRatio,
        loopCount: report.loopIncidents.length,
        secretFindings: report.secretSummaries.reduce((sum, s) => sum + s.occurrences, 0)
      };

      return {
        ok: true,
        result: {
          content: [
            { type: "text", text: formatted.trim() },
            { type: "text", text: JSON.stringify(summary, null, 2) }
          ]
        }
      };
    }

    if (name === "list_cache_breaks") {
      const targetPath = asOptionalString(args["path"], "path");
      const days = asOptionalNumber(args["days"], "days", 0) ?? 14;
      const limit = Math.floor(asOptionalNumber(args["limit"], "limit", 1) ?? 10);
      const kind = asOptionalString(args["kind"], "kind") ?? "all";
      if (
        kind !== "all" &&
        kind !== "idle_expiry" &&
        kind !== "prefix_break" &&
        kind !== "tail_break"
      ) {
        return {
          ok: false,
          code: -32602,
          message:
            'Parameter "kind" must be one of "all", "idle_expiry", "prefix_break", or "tail_break".'
        };
      }

      let report;
      try {
        report = auditLogs(targetPath, { days });
      } catch (err) {
        return {
          ok: true,
          result: makeToolResult(
            err instanceof Error ? err.message : String(err),
            true
          )
        };
      }

      const filtered =
        kind === "all"
          ? report.cacheIncidents
          : report.cacheIncidents.filter((inc) => inc.kind === (kind as CacheWasteKind));
      const incidents = filtered.slice(0, limit);

      return {
        ok: true,
        result: makeToolResult({
          scannedFiles: report.scannedFiles,
          totalMatchingIncidents: filtered.length,
          returnedCount: incidents.length,
          totalWastedUsd: report.wastedOnCacheUsd,
          incidents
        })
      };
    }

    if (name === "scan_text_secrets") {
      const text = args["text"];
      if (typeof text !== "string") {
        return {
          ok: false,
          code: -32602,
          message: 'Parameter "text" is required and must be a string.'
        };
      }

      const vault = new SecretVault();
      const events = new Map<string, RedactionEvent>();
      const redactedText = vault.redactString(
        text,
        { redactEnv: false, redactPatterns: true },
        events
      );
      const findings = Array.from(events.values()).map((ev) => ({
        category: ev.category,
        label: ev.label,
        occurrences: ev.outboundCount,
        maskedPreview: ev.maskedPreview,
        placeholder: ev.placeholder
      }));
      const foundCount = findings.reduce((sum, item) => sum + item.occurrences, 0);

      return {
        ok: true,
        result: makeToolResult({
          foundCount,
          findings,
          redactedText
        })
      };
    }

    if (name === "check_mcp_schema_drift") {
      const prevJson = args["previousToolsJson"];
      const currJson = args["currentToolsJson"];
      if (typeof prevJson !== "string" || typeof currJson !== "string") {
        return {
          ok: false,
          code: -32602,
          message:
            'Parameters "previousToolsJson" and "currentToolsJson" are required strings.'
        };
      }

      let prevParsed: unknown;
      let currParsed: unknown;
      try {
        prevParsed = JSON.parse(prevJson);
        currParsed = JSON.parse(currJson);
      } catch (err) {
        return {
          ok: true,
          result: makeToolResult(
            `Invalid JSON input: ${err instanceof Error ? err.message : String(err)}`,
            true
          )
        };
      }

      if (!Array.isArray(prevParsed) || !Array.isArray(currParsed)) {
        return {
          ok: true,
          result: makeToolResult(
            "Both previousToolsJson and currentToolsJson must serialize JSON arrays of tool definitions.",
            true
          )
        };
      }

      const drift = detectToolSchemaDrift(prevJson, currJson);
      if (!drift) {
        return {
          ok: true,
          result: makeToolResult({
            drifted: false,
            summary: "No tool schema drift or reordering detected. Prompt cache prefix is stable.",
            drift: null
          })
        };
      }

      const reasons: string[] = [];
      if (drift.reordered) reasons.push(`reordered (${drift.reorderedPreview ?? "order changed"})`);
      if (drift.addedTools.length > 0) reasons.push(`added: ${drift.addedTools.join(", ")}`);
      if (drift.removedTools.length > 0) reasons.push(`removed: ${drift.removedTools.join(", ")}`);
      if (drift.modifiedTools.length > 0) reasons.push(`modified: ${drift.modifiedTools.join(", ")}`);

      return {
        ok: true,
        result: makeToolResult({
          drifted: true,
          summary: `Tool schema drift detected (${reasons.join("; ")}). Sort and freeze tool definitions across turns to preserve prompt caching.`,
          drift
        })
      };
    }

    if (name === "scrub_coding_sessions") {
      const targetPath = asOptionalString(args["path"], "path");
      const days = asOptionalNumber(args["days"], "days", 0) ?? 0;
      const outputDir = asOptionalString(args["outputDir"], "outputDir");
      const dirtyOnly = asOptionalBoolean(args["dirtyOnly"], "dirtyOnly") ?? false;
      const loadEnv = asOptionalBoolean(args["loadEnv"], "loadEnv") ?? false;
      const privacy = asOptionalBoolean(args["privacy"], "privacy") ?? false;

      let report;
      try {
        report = scrubLogs(targetPath, {
          days,
          outputDir,
          dirtyOnly,
          loadEnv,
          privacySafe: privacy
        });
      } catch (err) {
        return {
          ok: true,
          result: makeToolResult(
            err instanceof Error ? err.message : String(err),
            true
          )
        };
      }

      const formatted = formatScrubReportTerminal(report, {
        targetHint: targetPath
      });
      return {
        ok: true,
        result: {
          content: [
            { type: "text", text: formatted.trim() },
            { type: "text", text: JSON.stringify(report, null, 2) }
          ]
        }
      };
    }

    return {
      ok: false,
      code: -32602,
      message: `Unknown tool: ${name}`
    };
  } catch (err) {
    if (err instanceof TypeError) {
      return { ok: false, code: -32602, message: err.message };
    }
    return {
      ok: true,
      result: makeToolResult(
        err instanceof Error ? err.message : String(err),
        true
      )
    };
  }
}

export function handleMcpRequest(msg: unknown): JsonRpcResponse | null {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return makeError(null, -32600, "Invalid Request");
  }

  const record = msg as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(record, "id") && record["id"] !== undefined;
  const rawId = record["id"];
  const id: string | number | null =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null
      ? rawId
      : null;

  const method = record["method"];
  if (typeof method !== "string" || method.length === 0) {
    if (!hasId) return null;
    return makeError(id, -32600, "Invalid Request: missing method");
  }

  // JSON-RPC notifications have no id and expect no response
  if (!hasId || method.startsWith("notifications/")) {
    return null;
  }

  const params =
    record["params"] && typeof record["params"] === "object" && !Array.isArray(record["params"])
      ? (record["params"] as Record<string, unknown>)
      : {};

  if (method === "initialize") {
    const requestedVersion =
      typeof params["protocolVersion"] === "string"
        ? params["protocolVersion"]
        : DEFAULT_PROTOCOL_VERSION;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION;

    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: "agentshunt",
          version: AGENTSHUNT_VERSION
        }
      }
    };
  }

  if (method === "ping") {
    return {
      jsonrpc: "2.0",
      id,
      result: {}
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS
      }
    };
  }

  if (method === "tools/call") {
    const toolName = params["name"];
    if (typeof toolName !== "string" || toolName.length === 0) {
      return makeError(id, -32602, 'Invalid params: "name" must be a non empty string.');
    }
    const rawArgs = params["arguments"];
    if (
      rawArgs !== undefined &&
      (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))
    ) {
      return makeError(id, -32602, 'Invalid params: "arguments" must be an object.');
    }
    const toolArgs = (rawArgs as Record<string, unknown> | undefined) ?? {};
    const outcome = callTool(toolName, toolArgs);
    if (!outcome.ok) {
      return makeError(id, outcome.code, outcome.message);
    }
    return {
      jsonrpc: "2.0",
      id,
      result: outcome.result
    };
  }

  return makeError(id, -32601, `Method not found: ${method}`);
}

export async function handleMcpRequestAsync(
  msg: unknown
): Promise<JsonRpcResponse | null> {
  if (
    msg &&
    typeof msg === "object" &&
    !Array.isArray(msg) &&
    (msg as Record<string, unknown>)["method"] === "tools/call"
  ) {
    const record = msg as Record<string, unknown>;
    const rawId = record["id"];
    const id: string | number | null =
      typeof rawId === "string" || typeof rawId === "number" || rawId === null
        ? rawId
        : null;
    const params =
      record["params"] && typeof record["params"] === "object" && !Array.isArray(record["params"])
        ? (record["params"] as Record<string, unknown>)
        : {};
    if (params["name"] === "audit_mcp_servers") {
      const rawArgs = params["arguments"];
      if (
        rawArgs !== undefined &&
        (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))
      ) {
        return makeError(id, -32602, 'Invalid params: "arguments" must be an object.');
      }
      const args = (rawArgs as Record<string, unknown> | undefined) ?? {};
      try {
        const configPath = asOptionalString(args["configPath"], "configPath");
        const runs = asOptionalNumber(args["runs"], "runs", 1) ?? 2;
        const timeoutMs = asOptionalNumber(args["timeoutMs"], "timeoutMs", 1000) ?? 20_000;
        const report = await auditMcpServers({ configPath, runs, timeoutMs });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: formatMcpAuditTerminal(report).trim() },
              { type: "text", text: JSON.stringify(report, null, 2) }
            ]
          }
        };
      } catch (err) {
        if (err instanceof TypeError) {
          return makeError(id, -32602, err.message);
        }
        return {
          jsonrpc: "2.0",
          id,
          result: makeToolResult(
            err instanceof Error ? err.message : String(err),
            true
          )
        };
      }
    }
  }
  return handleMcpRequest(msg);
}

type FramingMode = "ndjson" | "content-length";

function writeFramedResponse(
  output: NodeJS.WritableStream,
  response: JsonRpcResponse,
  framing: FramingMode
): void {
  const payload = JSON.stringify(response);
  if (framing === "content-length") {
    const byteLen = Buffer.byteLength(payload, "utf8");
    output.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
  } else {
    output.write(payload + "\n");
  }
}

export function startMcpStdioServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): void {
  let buffer: Buffer = Buffer.alloc(0);

  const dispatchPayload = (rawText: string, framing: FramingMode): void => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeFramedResponse(output, makeError(null, -32700, "Parse error"), framing);
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeFramedResponse(output, makeError(null, -32600, "Invalid Request"), framing);
        return;
      }
      void (async () => {
        for (const item of parsed) {
          const resp = await handleMcpRequestAsync(item);
          if (resp) writeFramedResponse(output, resp, framing);
        }
      })();
      return;
    }

    void handleMcpRequestAsync(parsed).then((resp) => {
      if (resp) {
        writeFramedResponse(output, resp, framing);
      }
    });
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      // Skip leading blank lines or whitespace before detecting framing
      let start = 0;
      while (
        start < buffer.length &&
        (buffer[start] === 0x0a || buffer[start] === 0x0d || buffer[start] === 0x20 || buffer[start] === 0x09)
      ) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
        if (buffer.length === 0) break;
      }

      // Check for LSP style Content-Length header framing
      const headAscii = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii");
      if (/^content-length:/i.test(headAscii)) {
        let headerEnd = buffer.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (headerEnd === -1) {
          headerEnd = buffer.indexOf("\n\n");
          sepLen = 2;
        }
        if (headerEnd === -1) {
          // Wait for full header
          return;
        }
        const headerBlock = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerBlock);
        if (!match) {
          buffer = buffer.subarray(headerEnd + sepLen);
          writeFramedResponse(output, makeError(null, -32700, "Invalid Content-Length header"), "content-length");
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = headerEnd + sepLen;
        if (buffer.length < bodyStart + contentLength) {
          // Wait for full body
          return;
        }
        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchPayload(bodyText, "content-length");
        continue;
      }

      // Otherwise treat as newline delimited JSON
      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        return;
      }
      const lineText = buffer.subarray(0, newlineIdx).toString("utf8");
      buffer = buffer.subarray(newlineIdx + 1);
      dispatchPayload(lineText, "ndjson");
    }
  };

  input.on("data", (chunk: Buffer | string) => {
    try {
      const next = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
      drainBuffer();
    } catch (err) {
      process.stderr.write(
        `AgentShunt MCP error: ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  });

  input.on("end", () => {
    if (buffer.length > 0) {
      const remaining = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (remaining && !/^content-length:/i.test(remaining)) {
        dispatchPayload(remaining, "ndjson");
      }
    }
  });
}
