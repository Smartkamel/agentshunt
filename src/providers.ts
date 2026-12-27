import crypto from "node:crypto";
import type {
  ContextSegment,
  ProviderName,
  TokenUsage,
  ToolCallInfo
} from "./types.js";

export interface UpstreamConfig {
  anthropic: string;
  openai: string;
  gemini: string;
}

export interface RouteResolution {
  provider: ProviderName;
  upstreamBaseUrl: string;
  upstreamPath: string;
  endpointLabel: string;
}

export interface NormalizedRequest {
  provider: ProviderName;
  model: string;
  stream: boolean;
  segments: ContextSegment[];
  requestToolCalls: ToolCallInfo[];
  promptPreview: string;
}

export interface StreamAccumulatorResult {
  model: string;
  usage: TokenUsage;
  responseText: string;
  thinkingText: string;
  toolCalls: ToolCallInfo[];
  stopReason: string | null;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // ~3.8 chars per token works accurately across code, JSON, and English prompts
  return Math.max(1, Math.ceil(text.length / 3.8));
}

export function shortHash(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 12);
}

function truncatePreview(text: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3) + "...";
}

export function resolveRoute(
  rawUrl: string,
  headers: Record<string, string | string[] | undefined>,
  upstreams: UpstreamConfig
): RouteResolution {
  const customUpstream =
    typeof headers["x-shunt-upstream"] === "string"
      ? headers["x-shunt-upstream"].replace(/\/+$/, "")
      : undefined;

  // Explicit prefixed paths: /anthropic/..., /openai/..., /gemini/...
  if (rawUrl.startsWith("/anthropic/")) {
    const sub = rawUrl.slice("/anthropic".length);
    return {
      provider: "anthropic",
      upstreamBaseUrl: customUpstream ?? upstreams.anthropic,
      upstreamPath: sub,
      endpointLabel: sub.split("?")[0] ?? sub
    };
  }
  if (rawUrl.startsWith("/openai/")) {
    const sub = rawUrl.slice("/openai".length);
    return {
      provider: "openai",
      upstreamBaseUrl: customUpstream ?? upstreams.openai,
      upstreamPath: sub,
      endpointLabel: sub.split("?")[0] ?? sub
    };
  }
  if (rawUrl.startsWith("/gemini/")) {
    const sub = rawUrl.slice("/gemini".length);
    return {
      provider: "gemini",
      upstreamBaseUrl: customUpstream ?? upstreams.gemini,
      upstreamPath: sub,
      endpointLabel: sub.split("?")[0] ?? sub
    };
  }

  // Transparent root-path detection (zero URL suffix needed for CLI tools)
  const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
  const hasAnthropicHeader =
    headers["anthropic-version"] !== undefined ||
    headers["x-api-key"] !== undefined;

  if (pathOnly.startsWith("/v1/messages") || (hasAnthropicHeader && pathOnly.startsWith("/v1/"))) {
    return {
      provider: "anthropic",
      upstreamBaseUrl: customUpstream ?? upstreams.anthropic,
      upstreamPath: rawUrl,
      endpointLabel: pathOnly
    };
  }

  if (
    pathOnly.startsWith("/v1beta/models") ||
    pathOnly.startsWith("/v1/models/") && pathOnly.includes(":generateContent") ||
    pathOnly.includes(":streamGenerateContent")
  ) {
    return {
      provider: "gemini",
      upstreamBaseUrl: customUpstream ?? upstreams.gemini,
      upstreamPath: rawUrl,
      endpointLabel: pathOnly
    };
  }

  if (
    pathOnly.startsWith("/v1/chat/completions") ||
    pathOnly.startsWith("/v1/responses") ||
    pathOnly.startsWith("/v1/completions") ||
    pathOnly.startsWith("/v1/embeddings") ||
    pathOnly.startsWith("/v1/models")
  ) {
    return {
      provider: "openai",
      upstreamBaseUrl: customUpstream ?? upstreams.openai,
      upstreamPath: rawUrl,
      endpointLabel: pathOnly
    };
  }

  // Fallback by header hint
  if (typeof headers["x-goog-api-key"] === "string") {
    return {
      provider: "gemini",
      upstreamBaseUrl: customUpstream ?? upstreams.gemini,
      upstreamPath: rawUrl,
      endpointLabel: pathOnly
    };
  }

  return {
    provider: "openai",
    upstreamBaseUrl: customUpstream ?? upstreams.openai,
    upstreamPath: rawUrl,
    endpointLabel: pathOnly
  };
}

function stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (typeof rec["text"] === "string") return rec["text"];
          if (typeof rec["content"] === "string") return rec["content"];
          if (typeof rec["thinking"] === "string") return `[thinking] ${rec["thinking"]}`;
          return JSON.stringify(rec);
        }
        return String(part);
      })
      .join("\n");
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content, null, 2);
  }
  return "";
}

function makeSegment(
  id: string,
  bucket: ContextSegment["bucket"],
  label: string,
  fullText: string
): ContextSegment {
  return {
    id,
    bucket,
    label,
    tokens: estimateTokens(fullText),
    chars: fullText.length,
    hash: shortHash(`${bucket}:${label}:${fullText}`),
    preview: truncatePreview(fullText),
    fullText
  };
}

export function normalizeRequest(
  provider: ProviderName,
  path: string,
  body: unknown
): NormalizedRequest {
  const segments: ContextSegment[] = [];
  const requestToolCalls: ToolCallInfo[] = [];

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      provider,
      model: extractModelFromPath(path) || "unknown",
      stream: path.includes("streamGenerateContent"),
      segments,
      requestToolCalls,
      promptPreview: ""
    };
  }

  const rec = body as Record<string, unknown>;
  const model =
    (typeof rec["model"] === "string" && rec["model"]) ||
    extractModelFromPath(path) ||
    "unknown";
  const stream =
    Boolean(rec["stream"]) || path.includes("streamGenerateContent");

  if (provider === "anthropic") {
    normalizeAnthropicRequest(rec, segments, requestToolCalls);
  } else if (provider === "gemini") {
    normalizeGeminiRequest(rec, segments, requestToolCalls);
  } else {
    normalizeOpenAiRequest(rec, segments, requestToolCalls);
  }

  const lastUserOrTool = [...segments]
    .reverse()
    .find((s) => s.bucket === "user" || s.bucket === "tool_results");
  const promptPreview = lastUserOrTool?.preview ?? segments[segments.length - 1]?.preview ?? "";

  return {
    provider,
    model,
    stream,
    segments,
    requestToolCalls,
    promptPreview
  };
}

function extractModelFromPath(path: string): string | null {
  const match = /\/models\/([^/:?]+)/.exec(path);
  return match?.[1] ?? null;
}

function normalizeAnthropicRequest(
  rec: Record<string, unknown>,
  segments: ContextSegment[],
  requestToolCalls: ToolCallInfo[]
): void {
  // System prompt blocks
  if (typeof rec["system"] === "string" && rec["system"].length > 0) {
    segments.push(makeSegment("system[0]", "system", "system[0]", rec["system"]));
  } else if (Array.isArray(rec["system"])) {
    rec["system"].forEach((block, idx) => {
      const text = stringifyContent(block);
      segments.push(makeSegment(`system[${idx}]`, "system", `system[${idx}]`, text));
    });
  }

  // Tools
  if (Array.isArray(rec["tools"]) && rec["tools"].length > 0) {
    const toolsText = JSON.stringify(rec["tools"], null, 2);
    segments.push(
      makeSegment(
        "tools",
        "tools",
        `tools (${rec["tools"].length} definitions)`,
        toolsText
      )
    );
  }

  // Messages
  const messages = Array.isArray(rec["messages"]) ? rec["messages"] : [];
  messages.forEach((msg, idx) => {
    if (!msg || typeof msg !== "object") return;
    const m = msg as Record<string, unknown>;
    const role = typeof m["role"] === "string" ? m["role"] : "user";
    const isLast = idx === messages.length - 1;
    const content = m["content"];

    if (Array.isArray(content)) {
      content.forEach((block, bIdx) => {
        if (!block || typeof block !== "object") {
          const text = String(block);
          segments.push(
            makeSegment(
              `msg[${idx}].${bIdx}`,
              isLast && role === "user" ? "user" : "history",
              `${role}[${idx}]`,
              text
            )
          );
          return;
        }
        const b = block as Record<string, unknown>;
        const bType = typeof b["type"] === "string" ? b["type"] : "text";
        if (bType === "tool_result") {
          const toolUseId = typeof b["tool_use_id"] === "string" ? b["tool_use_id"] : `id_${bIdx}`;
          const text = stringifyContent(b["content"]);
          segments.push(
            makeSegment(
              `msg[${idx}].tool_result.${bIdx}`,
              "tool_results",
              `tool_result (${toolUseId})`,
              text
            )
          );
        } else if (bType === "tool_use") {
          const name = typeof b["name"] === "string" ? b["name"] : "tool";
          const rawArgs = JSON.stringify(b["input"] ?? {});
          requestToolCalls.push({
            id: typeof b["id"] === "string" ? b["id"] : undefined,
            name,
            argumentsPreview: truncatePreview(rawArgs, 100),
            argumentsHash: shortHash(`${name}:${rawArgs}`),
            rawArguments: rawArgs
          });
          segments.push(
            makeSegment(
              `msg[${idx}].tool_use.${bIdx}`,
              "history",
              `assistant tool_use: ${name}`,
              rawArgs
            )
          );
        } else {
          const text = stringifyContent(b);
          segments.push(
            makeSegment(
              `msg[${idx}].${bIdx}`,
              isLast && role === "user" ? "user" : "history",
              `${role}[${idx}]`,
              text
            )
          );
        }
      });
    } else {
      const text = stringifyContent(content);
      segments.push(
        makeSegment(
          `msg[${idx}]`,
          isLast && role === "user" ? "user" : "history",
          `${role}[${idx}]`,
          text
        )
      );
    }
  });
}

function normalizeOpenAiRequest(
  rec: Record<string, unknown>,
  segments: ContextSegment[],
  requestToolCalls: ToolCallInfo[]
): void {
  // OpenAI Responses API uses `instructions` + `input`
  if (typeof rec["instructions"] === "string" && rec["instructions"].length > 0) {
    segments.push(
      makeSegment("system[0]", "system", "instructions", rec["instructions"])
    );
  }

  if (Array.isArray(rec["tools"]) && rec["tools"].length > 0) {
    const toolsText = JSON.stringify(rec["tools"], null, 2);
    segments.push(
      makeSegment(
        "tools",
        "tools",
        `tools (${rec["tools"].length} definitions)`,
        toolsText
      )
    );
  }

  const messages = Array.isArray(rec["messages"])
    ? rec["messages"]
    : Array.isArray(rec["input"])
      ? rec["input"]
      : typeof rec["input"] === "string"
        ? [{ role: "user", content: rec["input"] }]
        : [];

  let systemCount = 0;
  messages.forEach((msg, idx) => {
    if (!msg || typeof msg !== "object") return;
    const m = msg as Record<string, unknown>;
    const role = typeof m["role"] === "string" ? m["role"] : "user";
    const type = typeof m["type"] === "string" ? m["type"] : "";
    const isLast = idx === messages.length - 1;

    if (role === "system" || role === "developer") {
      const text = stringifyContent(m["content"]);
      segments.push(
        makeSegment(`system[${systemCount}]`, "system", `${role}[${systemCount}]`, text)
      );
      systemCount += 1;
      return;
    }

    if (role === "tool" || type === "function_call_output") {
      const name =
        (typeof m["name"] === "string" && m["name"]) ||
        (typeof m["tool_call_id"] === "string" && m["tool_call_id"]) ||
        (typeof m["call_id"] === "string" && m["call_id"]) ||
        `tool_${idx}`;
      const text = stringifyContent(m["content"] ?? m["output"]);
      segments.push(
        makeSegment(`msg[${idx}].tool`, "tool_results", `tool_result (${name})`, text)
      );
      return;
    }

    if (Array.isArray(m["tool_calls"])) {
      for (const tc of m["tool_calls"]) {
        if (!tc || typeof tc !== "object") continue;
        const tcRec = tc as Record<string, unknown>;
        const fn = tcRec["function"] as Record<string, unknown> | undefined;
        const name = typeof fn?.["name"] === "string" ? fn["name"] : "tool";
        const rawArgs =
          typeof fn?.["arguments"] === "string"
            ? fn["arguments"]
            : JSON.stringify(fn?.["arguments"] ?? {});
        requestToolCalls.push({
          id: typeof tcRec["id"] === "string" ? tcRec["id"] : undefined,
          name,
          argumentsPreview: truncatePreview(rawArgs, 100),
          argumentsHash: shortHash(`${name}:${rawArgs}`),
          rawArguments: rawArgs
        });
      }
    }

    const text = stringifyContent(m["content"] ?? m["arguments"] ?? m);
    segments.push(
      makeSegment(
        `msg[${idx}]`,
        isLast && role === "user" ? "user" : "history",
        `${role}[${idx}]`,
        text
      )
    );
  });
}

function normalizeGeminiRequest(
  rec: Record<string, unknown>,
  segments: ContextSegment[],
  requestToolCalls: ToolCallInfo[]
): void {
  const sysInst = rec["systemInstruction"] ?? rec["system_instruction"];
  if (sysInst) {
    const text = stringifyContent(
      (sysInst as Record<string, unknown>)["parts"] ?? sysInst
    );
    segments.push(makeSegment("system[0]", "system", "systemInstruction", text));
  }

  if (Array.isArray(rec["tools"]) && rec["tools"].length > 0) {
    const toolsText = JSON.stringify(rec["tools"], null, 2);
    segments.push(
      makeSegment("tools", "tools", `tools (${rec["tools"].length})`, toolsText)
    );
  }

  const contents = Array.isArray(rec["contents"]) ? rec["contents"] : [];
  contents.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const c = item as Record<string, unknown>;
    const role = typeof c["role"] === "string" ? c["role"] : "user";
    const isLast = idx === contents.length - 1;
    const parts = Array.isArray(c["parts"]) ? c["parts"] : [];

    parts.forEach((part, pIdx) => {
      if (!part || typeof part !== "object") return;
      const p = part as Record<string, unknown>;
      if (p["functionResponse"] && typeof p["functionResponse"] === "object") {
        const fr = p["functionResponse"] as Record<string, unknown>;
        const name = typeof fr["name"] === "string" ? fr["name"] : `fn_${pIdx}`;
        const text = JSON.stringify(fr["response"] ?? fr);
        segments.push(
          makeSegment(
            `contents[${idx}].fn_res.${pIdx}`,
            "tool_results",
            `functionResponse (${name})`,
            text
          )
        );
      } else if (p["functionCall"] && typeof p["functionCall"] === "object") {
        const fc = p["functionCall"] as Record<string, unknown>;
        const name = typeof fc["name"] === "string" ? fc["name"] : "function";
        const rawArgs = JSON.stringify(fc["args"] ?? {});
        requestToolCalls.push({
          name,
          argumentsPreview: truncatePreview(rawArgs, 100),
          argumentsHash: shortHash(`${name}:${rawArgs}`),
          rawArguments: rawArgs
        });
        segments.push(
          makeSegment(
            `contents[${idx}].fn_call.${pIdx}`,
            "history",
            `model functionCall: ${name}`,
            rawArgs
          )
        );
      } else {
        const text = stringifyContent(p);
        segments.push(
          makeSegment(
            `contents[${idx}].${pIdx}`,
            isLast && role === "user" ? "user" : "history",
            `${role}[${idx}]`,
            text
          )
        );
      }
    });
  });
}

/**
 * Incremental SSE parser supporting Anthropic, OpenAI (Chat + Responses), and Gemini streams.
 */
export class ProviderStreamAccumulator {
  private sseBuffer = "";
  private model: string;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private reasoningTokens = 0;
  private sawUsage = false;
  private responseText = "";
  private thinkingText = "";
  private stopReason: string | null = null;
  private readonly toolBuffers = new Map<
    number | string,
    { id?: string; name: string; args: string }
  >();

  constructor(
    private readonly provider: ProviderName,
    initialModel: string,
    private readonly fallbackInputTokens: number
  ) {
    this.model = initialModel;
  }

  pushChunk(chunk: string): void {
    this.sseBuffer += chunk;
    const boundaryRegex = /\r?\n\r?\n/;
    while (true) {
      const match = boundaryRegex.exec(this.sseBuffer);
      if (!match || match.index === undefined) break;
      const rawEvent = this.sseBuffer.slice(0, match.index);
      this.sseBuffer = this.sseBuffer.slice(match.index + match[0].length);
      this.parseEvent(rawEvent);
    }
  }

  finalize(): StreamAccumulatorResult {
    if (this.sseBuffer.trim().length > 0) {
      this.parseEvent(this.sseBuffer);
      this.sseBuffer = "";
    }
    return this.snapshot();
  }

  snapshot(): StreamAccumulatorResult {
    const input = this.sawUsage ? this.inputTokens : this.fallbackInputTokens;
    const output = this.sawUsage
      ? this.outputTokens
      : estimateTokens(this.responseText + this.thinkingText);
    const total = input + output + this.cacheReadTokens + this.cacheWriteTokens;

    const toolCalls: ToolCallInfo[] = Array.from(this.toolBuffers.values()).map(
      (tb) => ({
        id: tb.id,
        name: tb.name,
        argumentsPreview: truncatePreview(tb.args, 100),
        argumentsHash: shortHash(`${tb.name}:${tb.args}`),
        rawArguments: tb.args
      })
    );

    return {
      model: this.model,
      usage: {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: this.cacheReadTokens,
        cacheWriteTokens: this.cacheWriteTokens,
        reasoningTokens: this.reasoningTokens,
        totalTokens: total,
        estimated: !this.sawUsage
      },
      responseText: this.responseText,
      thinkingText: this.thinkingText,
      toolCalls,
      stopReason: this.stopReason
    };
  }

  private parseEvent(rawEvent: string): void {
    const lines = rawEvent.split(/\r?\n/);
    const dataParts: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataParts.push(line.slice(5).trimStart());
      }
    }
    if (dataParts.length === 0) return;
    const payloadStr = dataParts.join("\n").trim();
    if (!payloadStr || payloadStr === "[DONE]") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadStr);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;

    if (this.provider === "anthropic") {
      this.consumeAnthropicEvent(obj);
    } else if (this.provider === "gemini") {
      this.consumeGeminiEvent(obj);
    } else {
      this.consumeOpenAiEvent(obj);
    }
  }

  private consumeAnthropicEvent(obj: Record<string, unknown>): void {
    const type = obj["type"];
    if (type === "message_start") {
      const msg = obj["message"] as Record<string, unknown> | undefined;
      if (typeof msg?.["model"] === "string") {
        this.model = msg["model"];
      }
      const usage = msg?.["usage"] as Record<string, unknown> | undefined;
      if (usage) {
        this.sawUsage = true;
        if (typeof usage["input_tokens"] === "number") {
          this.inputTokens = usage["input_tokens"];
        }
        if (typeof usage["cache_read_input_tokens"] === "number") {
          this.cacheReadTokens = usage["cache_read_input_tokens"];
        }
        if (typeof usage["cache_creation_input_tokens"] === "number") {
          this.cacheWriteTokens = usage["cache_creation_input_tokens"];
        }
        if (typeof usage["output_tokens"] === "number") {
          this.outputTokens = Math.max(this.outputTokens, usage["output_tokens"]);
        }
      }
    } else if (type === "content_block_start") {
      const index = typeof obj["index"] === "number" ? obj["index"] : 0;
      const block = obj["content_block"] as Record<string, unknown> | undefined;
      if (block?.["type"] === "tool_use") {
        this.toolBuffers.set(index, {
          id: typeof block["id"] === "string" ? block["id"] : undefined,
          name: typeof block["name"] === "string" ? block["name"] : "tool",
          args: ""
        });
      }
    } else if (type === "content_block_delta") {
      const index = typeof obj["index"] === "number" ? obj["index"] : 0;
      const delta = obj["delta"] as Record<string, unknown> | undefined;
      if (delta?.["type"] === "text_delta" && typeof delta["text"] === "string") {
        this.responseText += delta["text"];
      } else if (
        delta?.["type"] === "thinking_delta" &&
        typeof delta["thinking"] === "string"
      ) {
        this.thinkingText += delta["thinking"];
      } else if (
        delta?.["type"] === "input_json_delta" &&
        typeof delta["partial_json"] === "string"
      ) {
        const existing = this.toolBuffers.get(index);
        if (existing) {
          existing.args += delta["partial_json"];
        }
      }
    } else if (type === "message_delta") {
      const delta = obj["delta"] as Record<string, unknown> | undefined;
      if (typeof delta?.["stop_reason"] === "string") {
        this.stopReason = delta["stop_reason"];
      }
      const usage = obj["usage"] as Record<string, unknown> | undefined;
      if (usage && typeof usage["output_tokens"] === "number") {
        this.sawUsage = true;
        this.outputTokens = usage["output_tokens"];
      }
    }
  }

  private consumeOpenAiEvent(obj: Record<string, unknown>): void {
    if (typeof obj["model"] === "string") {
      this.model = obj["model"];
    }

    // OpenAI Responses API events
    if (typeof obj["type"] === "string") {
      if (obj["type"] === "response.output_text.delta" && typeof obj["delta"] === "string") {
        this.responseText += obj["delta"];
      }
      if (obj["type"] === "response.completed") {
        const resp = obj["response"] as Record<string, unknown> | undefined;
        const usage = resp?.["usage"] as Record<string, unknown> | undefined;
        if (usage) {
          this.consumeOpenAiUsage(usage);
        }
      }
    }

    // OpenAI Chat Completions stream chunks
    const choices = obj["choices"];
    if (Array.isArray(choices) && choices.length > 0) {
      const first = choices[0] as Record<string, unknown>;
      if (typeof first["finish_reason"] === "string") {
        this.stopReason = first["finish_reason"];
      }
      const delta = first["delta"] as Record<string, unknown> | undefined;
      if (typeof delta?.["content"] === "string") {
        this.responseText += delta["content"];
      }
      if (typeof delta?.["reasoning_content"] === "string") {
        this.thinkingText += delta["reasoning_content"];
      }
      const toolCalls = delta?.["tool_calls"];
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          if (!tc || typeof tc !== "object") continue;
          const t = tc as Record<string, unknown>;
          const idx = typeof t["index"] === "number" ? t["index"] : 0;
          const fn = t["function"] as Record<string, unknown> | undefined;
          const existing = this.toolBuffers.get(idx) ?? {
            id: typeof t["id"] === "string" ? t["id"] : undefined,
            name: "",
            args: ""
          };
          if (typeof t["id"] === "string") existing.id = t["id"];
          if (typeof fn?.["name"] === "string") existing.name += fn["name"];
          if (typeof fn?.["arguments"] === "string") existing.args += fn["arguments"];
          this.toolBuffers.set(idx, existing);
        }
      }
    }

    const usage = obj["usage"] as Record<string, unknown> | undefined;
    if (usage) {
      this.consumeOpenAiUsage(usage);
    }
  }

  private consumeOpenAiUsage(usage: Record<string, unknown>): void {
    this.sawUsage = true;
    const promptTokens =
      typeof usage["prompt_tokens"] === "number"
        ? usage["prompt_tokens"]
        : typeof usage["input_tokens"] === "number"
          ? usage["input_tokens"]
          : 0;
    const completionTokens =
      typeof usage["completion_tokens"] === "number"
        ? usage["completion_tokens"]
        : typeof usage["output_tokens"] === "number"
          ? usage["output_tokens"]
          : 0;

    const promptDetails = (usage["prompt_tokens_details"] ??
      usage["input_tokens_details"]) as Record<string, unknown> | undefined;
    const cachedTokens =
      typeof promptDetails?.["cached_tokens"] === "number"
        ? promptDetails["cached_tokens"]
        : 0;

    const completionDetails = (usage["completion_tokens_details"] ??
      usage["output_tokens_details"]) as Record<string, unknown> | undefined;
    const reasoningTokens =
      typeof completionDetails?.["reasoning_tokens"] === "number"
        ? completionDetails["reasoning_tokens"]
        : 0;

    this.cacheReadTokens = cachedTokens;
    this.inputTokens = Math.max(0, promptTokens - cachedTokens);
    this.outputTokens = completionTokens;
    this.reasoningTokens = reasoningTokens;
  }

  private consumeGeminiEvent(obj: Record<string, unknown>): void {
    if (typeof obj["modelVersion"] === "string") {
      this.model = obj["modelVersion"];
    }
    const candidates = obj["candidates"];
    if (Array.isArray(candidates) && candidates.length > 0) {
      const first = candidates[0] as Record<string, unknown>;
      if (typeof first["finishReason"] === "string") {
        this.stopReason = first["finishReason"];
      }
      const content = first["content"] as Record<string, unknown> | undefined;
      const parts = Array.isArray(content?.["parts"]) ? content["parts"] : [];
      parts.forEach((p, idx) => {
        if (!p || typeof p !== "object") return;
        const part = p as Record<string, unknown>;
        if (typeof part["text"] === "string") {
          this.responseText += part["text"];
        }
        if (part["functionCall"] && typeof part["functionCall"] === "object") {
          const fc = part["functionCall"] as Record<string, unknown>;
          const name = typeof fc["name"] === "string" ? fc["name"] : "function";
          const args = JSON.stringify(fc["args"] ?? {});
          this.toolBuffers.set(`gemini_${idx}_${name}`, { name, args });
        }
      });
    }

    const usage = obj["usageMetadata"] as Record<string, unknown> | undefined;
    if (usage) {
      this.sawUsage = true;
      const prompt =
        typeof usage["promptTokenCount"] === "number" ? usage["promptTokenCount"] : 0;
      const cached =
        typeof usage["cachedContentTokenCount"] === "number"
          ? usage["cachedContentTokenCount"]
          : 0;
      const candidatesTokens =
        typeof usage["candidatesTokenCount"] === "number"
          ? usage["candidatesTokenCount"]
          : 0;
      const thoughts =
        typeof usage["thoughtsTokenCount"] === "number"
          ? usage["thoughtsTokenCount"]
          : 0;
      this.cacheReadTokens = cached;
      this.inputTokens = Math.max(0, prompt - cached);
      this.outputTokens = candidatesTokens;
      this.reasoningTokens = thoughts;
    }
  }
}

export function parseNonStreamingResponse(
  provider: ProviderName,
  initialModel: string,
  fallbackInputTokens: number,
  body: unknown
): StreamAccumulatorResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      model: initialModel,
      usage: {
        inputTokens: fallbackInputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: fallbackInputTokens,
        estimated: true
      },
      responseText: "",
      thinkingText: "",
      toolCalls: [],
      stopReason: null
    };
  }

  const obj = body as Record<string, unknown>;
  let model = initialModel;
  let responseText = "";
  let thinkingText = "";
  let stopReason: string | null = null;
  const toolCalls: ToolCallInfo[] = [];
  let inputTokens = fallbackInputTokens;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let sawUsage = false;

  if (provider === "anthropic") {
    if (typeof obj["model"] === "string") model = obj["model"];
    if (typeof obj["stop_reason"] === "string") stopReason = obj["stop_reason"];
    const content = Array.isArray(obj["content"]) ? obj["content"] : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b["type"] === "text" && typeof b["text"] === "string") {
        responseText += b["text"];
      } else if (b["type"] === "thinking" && typeof b["thinking"] === "string") {
        thinkingText += b["thinking"];
      } else if (b["type"] === "tool_use") {
        const name = typeof b["name"] === "string" ? b["name"] : "tool";
        const rawArgs = JSON.stringify(b["input"] ?? {});
        toolCalls.push({
          id: typeof b["id"] === "string" ? b["id"] : undefined,
          name,
          argumentsPreview: truncatePreview(rawArgs, 100),
          argumentsHash: shortHash(`${name}:${rawArgs}`),
          rawArguments: rawArgs
        });
      }
    }
    const usage = obj["usage"] as Record<string, unknown> | undefined;
    if (usage) {
      sawUsage = true;
      inputTokens = typeof usage["input_tokens"] === "number" ? usage["input_tokens"] : 0;
      outputTokens = typeof usage["output_tokens"] === "number" ? usage["output_tokens"] : 0;
      cacheReadTokens =
        typeof usage["cache_read_input_tokens"] === "number"
          ? usage["cache_read_input_tokens"]
          : 0;
      cacheWriteTokens =
        typeof usage["cache_creation_input_tokens"] === "number"
          ? usage["cache_creation_input_tokens"]
          : 0;
    }
  } else if (provider === "gemini") {
    const acc = new ProviderStreamAccumulator("gemini", initialModel, fallbackInputTokens);
    acc.pushChunk(`data: ${JSON.stringify(obj)}\n\n`);
    return acc.finalize();
  } else {
    if (typeof obj["model"] === "string") model = obj["model"];
    const choices = Array.isArray(obj["choices"]) ? obj["choices"] : [];
    if (choices.length > 0) {
      const first = choices[0] as Record<string, unknown>;
      if (typeof first["finish_reason"] === "string") stopReason = first["finish_reason"];
      const message = first["message"] as Record<string, unknown> | undefined;
      if (typeof message?.["content"] === "string") {
        responseText = message["content"];
      }
      if (Array.isArray(message?.["tool_calls"])) {
        for (const tc of message["tool_calls"]) {
          if (!tc || typeof tc !== "object") continue;
          const t = tc as Record<string, unknown>;
          const fn = t["function"] as Record<string, unknown> | undefined;
          const name = typeof fn?.["name"] === "string" ? fn["name"] : "tool";
          const rawArgs =
            typeof fn?.["arguments"] === "string"
              ? fn["arguments"]
              : JSON.stringify(fn?.["arguments"] ?? {});
          toolCalls.push({
            id: typeof t["id"] === "string" ? t["id"] : undefined,
            name,
            argumentsPreview: truncatePreview(rawArgs, 100),
            argumentsHash: shortHash(`${name}:${rawArgs}`),
            rawArguments: rawArgs
          });
        }
      }
    }
    const usage = obj["usage"] as Record<string, unknown> | undefined;
    if (usage) {
      sawUsage = true;
      const prompt =
        typeof usage["prompt_tokens"] === "number"
          ? usage["prompt_tokens"]
          : typeof usage["input_tokens"] === "number"
            ? usage["input_tokens"]
            : 0;
      const promptDetails = (usage["prompt_tokens_details"] ??
        usage["input_tokens_details"]) as Record<string, unknown> | undefined;
      cacheReadTokens =
        typeof promptDetails?.["cached_tokens"] === "number"
          ? promptDetails["cached_tokens"]
          : 0;
      inputTokens = Math.max(0, prompt - cacheReadTokens);
      outputTokens =
        typeof usage["completion_tokens"] === "number"
          ? usage["completion_tokens"]
          : typeof usage["output_tokens"] === "number"
            ? usage["output_tokens"]
            : 0;
      const compDetails = (usage["completion_tokens_details"] ??
        usage["output_tokens_details"]) as Record<string, unknown> | undefined;
      reasoningTokens =
        typeof compDetails?.["reasoning_tokens"] === "number"
          ? compDetails["reasoning_tokens"]
          : 0;
    }
  }

  return {
    model,
    usage: {
      inputTokens,
      outputTokens: sawUsage ? outputTokens : estimateTokens(responseText + thinkingText),
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      estimated: !sawUsage
    },
    responseText,
    thinkingText,
    toolCalls,
    stopReason
  };
}
