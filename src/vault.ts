import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArmedSecretSummary, RedactionEvent } from "./types.js";

export type JwtExpiryStatus = "expired" | "unexpired" | "no_exp" | "invalid";

export type RotationPriority = "high" | "low";

export interface JwtExpiryBreakdown {
  expired: number;
  unexpired: number;
  noExp: number;
}

const PLACEHOLDER_PREFIX = "__SHUNT_SECRET_";
const PLACEHOLDER_REGEX = /__SHUNT_SECRET_[A-Z0-9]+_\d{2,}__/g;

interface SecretEntry {
  id: string;
  category: string;
  label: string;
  source: "env" | "pattern";
  rawValue: string;
  placeholder: string;
  maskedPreview: string;
  totalRedactions: number;
  totalRestorations: number;
}

interface PatternRule {
  category: string;
  label: string;
  regex: RegExp;
}

const BUILTIN_PATTERNS: PatternRule[] = [
  {
    category: "PEM",
    label: "Private Key PEM",
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{32,}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
  },
  {
    category: "ANTHROPIC",
    label: "Anthropic API Key",
    regex: /\bsk-ant-[a-zA-Z0-9_-]{20,}\b/g
  },
  {
    category: "OPENAI",
    label: "OpenAI API Key",
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[a-zA-Z0-9_-]{24,}\b/g
  },
  {
    category: "STRIPE",
    label: "Stripe Secret Key",
    regex: /\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{16,}\b/g
  },
  {
    category: "AWS",
    label: "AWS Access Key ID",
    regex: /\bAKIA[0-9A-Z]{16}\b/g
  },
  {
    category: "GITHUB",
    label: "GitHub Token",
    regex: /\b(?:ghp_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,}|gho_[a-zA-Z0-9]{30,})\b/g
  },
  {
    category: "SLACK",
    label: "Slack Token",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g
  },
  {
    category: "GOOGLE",
    label: "Google API Key",
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g
  },
  {
    category: "DBURL",
    label: "Database Connection URL",
    regex:
      /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s"'`]+:[^@\s"'`]{4,}@[^\s"'`]+/g
  },
  {
    category: "JWT",
    label: "JSON Web Token",
    regex: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g
  }
];

export function computeBuiltinPatternsDigest(): string {
  const canonical = BUILTIN_PATTERNS.map(
    (r) => `${r.category}:${r.regex.source}:${r.regex.flags}`
  ).join("\n");
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 12);
}

export function inspectJwtExpiry(
  token: string,
  nowMs = Date.now()
): { status: JwtExpiryStatus; expUnix: number | null } {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return { status: "invalid", expUnix: null };
  }
  let payload: unknown;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    payload = JSON.parse(decoded);
  } catch {
    return { status: "invalid", expUnix: null };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: "invalid", expUnix: null };
  }
  const exp = (payload as Record<string, unknown>)["exp"];
  if (exp === undefined || exp === null) {
    return { status: "no_exp", expUnix: null };
  }
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return { status: "invalid", expUnix: null };
  }
  const expSec = exp > 1e12 ? exp / 1000 : exp;
  return {
    status: expSec * 1000 <= nowMs ? "expired" : "unexpired",
    expUnix: Math.floor(expSec)
  };
}

export function computeCategoryRotationTriage(
  category: string,
  distinctRawValues: Iterable<string>,
  nowMs = Date.now()
): { rotationPriority: RotationPriority; jwtBreakdown?: JwtExpiryBreakdown } {
  if (category !== "JWT") {
    return { rotationPriority: "high" };
  }
  let expired = 0;
  let unexpired = 0;
  let noExp = 0;
  const seen = new Set<string>();
  for (const raw of distinctRawValues) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    const { status } = inspectJwtExpiry(raw, nowMs);
    if (status === "expired") {
      expired += 1;
    } else if (status === "unexpired") {
      unexpired += 1;
    } else {
      noExp += 1;
    }
  }
  const rotationPriority: RotationPriority =
    expired > 0 && unexpired === 0 && noExp === 0 ? "low" : "high";
  return {
    rotationPriority,
    jwtBreakdown: { expired, unexpired, noExp }
  };
}

const IGNORED_ENV_KEYS = new Set([
  "NODE_ENV",
  "PORT",
  "HOST",
  "HOSTNAME",
  "DEBUG",
  "LOG_LEVEL",
  "TZ",
  "LANG",
  "LC_ALL",
  "PWD",
  "HOME",
  "PATH",
  "SHELL",
  "TERM",
  "EDITOR",
  "CI",
  "APP_ENV",
  "APP_NAME",
  "APP_URL",
  "NEXT_PUBLIC_APP_URL",
  "VITE_APP_URL",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "GEMINI_BASE_URL"
]);

const SENSITIVE_ENV_KEY_HINT =
  /(?:KEY|SECRET|TOKEN|PASS|PWD|AUTH|CRED|SIGNING|PRIVATE|DATABASE_URL|REDIS_URL|MONGO|DSN|WEBHOOK|CERT)/i;

export function maskSecretValue(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= 8) {
    return "***";
  }
  const head = clean.slice(0, Math.min(6, Math.floor(clean.length / 4)));
  const tail = clean.slice(-4);
  return `${head}***${tail}`;
}

function looksLikeSecretEnvEntry(key: string, value: string): boolean {
  if (IGNORED_ENV_KEYS.has(key.toUpperCase())) return false;
  if (value.length < 8) return false;
  if (/^(true|false|yes|no|null|undefined|\d+)$/i.test(value)) return false;
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/.*)?$/i.test(value)) {
    return false;
  }
  if (SENSITIVE_ENV_KEY_HINT.test(key)) return true;
  if (value.length >= 20 && /[A-Za-z]/.test(value) && /[0-9_-]/.test(value)) {
    return true;
  }
  return false;
}

export function parseDotEnv(content: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ")
      ? line.slice("export ".length).trim()
      : line;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    let value = withoutExport.slice(eqIndex + 1).trim();
    if (!key) continue;
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.indexOf(" #");
      if (commentIndex >= 0) {
        value = value.slice(0, commentIndex).trim();
      }
    }
    if (value.length > 0) {
      entries.push({ key, value });
    }
  }
  return entries;
}

export class SecretVault {
  private readonly valueToEntry = new Map<string, SecretEntry>();
  private readonly placeholderToEntry = new Map<string, SecretEntry>();
  private readonly categoryCounters = new Map<string, number>();

  loadEnvFilesFromDir(dir: string, explicitFiles?: string[]): number {
    const candidateFiles =
      explicitFiles && explicitFiles.length > 0
        ? explicitFiles.map((f) => (path.isAbsolute(f) ? f : path.join(dir, f)))
        : [
            path.join(dir, ".env"),
            path.join(dir, ".env.local"),
            path.join(dir, ".env.development")
          ];

    let loaded = 0;
    for (const filePath of candidateFiles) {
      if (!fs.existsSync(filePath)) continue;
      let content: string;
      try {
        content = fs.readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
      const pairs = parseDotEnv(content);
      for (const { key, value } of pairs) {
        if (!looksLikeSecretEnvEntry(key, value)) continue;
        this.registerSecret(value, "ENV", key, "env");
        loaded += 1;
      }
    }
    return loaded;
  }

  registerSecret(
    rawValue: string,
    category: string,
    label: string,
    source: "env" | "pattern"
  ): SecretEntry {
    const existing = this.valueToEntry.get(rawValue);
    if (existing) {
      return existing;
    }
    const cleanCat = category.toUpperCase().replace(/[^A-Z0-9]/g, "") || "SEC";
    const nextNum = (this.categoryCounters.get(cleanCat) ?? 0) + 1;
    this.categoryCounters.set(cleanCat, nextNum);
    const padded = String(nextNum).padStart(2, "0");
    const placeholder = `${PLACEHOLDER_PREFIX}${cleanCat}_${padded}__`;
    const entry: SecretEntry = {
      id: `${cleanCat.toLowerCase()}_${padded}`,
      category: cleanCat,
      label,
      source,
      rawValue,
      placeholder,
      maskedPreview: maskSecretValue(rawValue),
      totalRedactions: 0,
      totalRestorations: 0
    };
    this.valueToEntry.set(rawValue, entry);
    this.placeholderToEntry.set(placeholder, entry);
    return entry;
  }

  getArmedSecrets(): ArmedSecretSummary[] {
    return Array.from(this.valueToEntry.values()).map((entry) => ({
      id: entry.id,
      category: entry.category,
      label: entry.label,
      source: entry.source,
      maskedPreview: entry.maskedPreview,
      placeholder: entry.placeholder,
      totalRedactions: entry.totalRedactions,
      totalRestorations: entry.totalRestorations
    }));
  }

  getRawValueForPlaceholder(placeholder: string): string | undefined {
    return this.placeholderToEntry.get(placeholder)?.rawValue;
  }

  redactString(
    input: string,
    options: { redactEnv: boolean; redactPatterns: boolean },
    turnRedactions: Map<string, RedactionEvent>
  ): string {
    if (!input || (!options.redactEnv && !options.redactPatterns)) {
      return input;
    }

    let output = input;

    // 1. Replace armed .env secrets longest-first to avoid partial collisions
    if (options.redactEnv) {
      const envEntries = Array.from(this.valueToEntry.values())
        .filter((e) => e.source === "env")
        .sort((a, b) => b.rawValue.length - a.rawValue.length);

      for (const entry of envEntries) {
        if (!output.includes(entry.rawValue)) continue;
        const parts = output.split(entry.rawValue);
        const occurrences = parts.length - 1;
        output = parts.join(entry.placeholder);
        this.recordOutboundRedaction(entry, occurrences, turnRedactions);
      }
    }

    // 2. Scan for known secret patterns
    if (options.redactPatterns) {
      for (const rule of BUILTIN_PATTERNS) {
        rule.regex.lastIndex = 0;
        output = output.replace(rule.regex, (match) => {
          if (match.startsWith(PLACEHOLDER_PREFIX)) {
            return match;
          }
          const entry = this.registerSecret(
            match,
            rule.category,
            rule.label,
            "pattern"
          );
          this.recordOutboundRedaction(entry, 1, turnRedactions);
          return entry.placeholder;
        });
      }
    }

    return output;
  }

  redactJsonValue<T>(
    value: T,
    options: { redactEnv: boolean; redactPatterns: boolean }
  ): { sanitized: T; redactions: RedactionEvent[] } {
    const turnRedactions = new Map<string, RedactionEvent>();

    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        return this.redactString(node, options, turnRedactions);
      }
      if (Array.isArray(node)) {
        return node.map((item) => walk(item));
      }
      if (node !== null && typeof node === "object") {
        const result: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
          result[key] = walk(val);
        }
        return result;
      }
      return node;
    };

    const sanitized = walk(value) as T;
    return {
      sanitized,
      redactions: Array.from(turnRedactions.values())
    };
  }

  /**
   * Restores placeholders inside a plain string and returns restoration counts per placeholder.
   */
  restoreString(
    input: string,
    turnRedactions?: Map<string, RedactionEvent>
  ): { restored: string; restoredCount: number } {
    if (!input || !input.includes(PLACEHOLDER_PREFIX)) {
      return { restored: input, restoredCount: 0 };
    }
    let restoredCount = 0;
    const restored = input.replace(PLACEHOLDER_REGEX, (placeholder) => {
      const entry = this.placeholderToEntry.get(placeholder);
      if (!entry) return placeholder;
      entry.totalRestorations += 1;
      restoredCount += 1;
      if (turnRedactions) {
        const existing = turnRedactions.get(entry.placeholder);
        if (existing) {
          existing.inboundRestoredCount += 1;
        } else {
          turnRedactions.set(entry.placeholder, {
            id: entry.id,
            category: entry.category,
            label: entry.label,
            source: entry.source,
            maskedPreview: entry.maskedPreview,
            placeholder: entry.placeholder,
            outboundCount: 0,
            inboundRestoredCount: 1
          });
        }
      }
      return entry.rawValue;
    });
    return { restored, restoredCount };
  }

  restoreJsonValue<T>(
    value: T,
    turnRedactions?: Map<string, RedactionEvent>
  ): { restored: T; restoredCount: number } {
    let totalRestored = 0;
    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        const { restored, restoredCount } = this.restoreString(node, turnRedactions);
        totalRestored += restoredCount;
        return restored;
      }
      if (Array.isArray(node)) {
        return node.map((item) => walk(item));
      }
      if (node !== null && typeof node === "object") {
        const result: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          result[k] = walk(v);
        }
        return result;
      }
      return node;
    };
    return { restored: walk(value) as T, restoredCount: totalRestored };
  }

  createPlainStreamUnredactor(
    turnRedactions?: Map<string, RedactionEvent>
  ): StreamTextUnredactor {
    return new StreamTextUnredactor(this, turnRedactions);
  }

  createSseStreamUnredactor(
    turnRedactions?: Map<string, RedactionEvent>
  ): SseStreamUnredactor {
    return new SseStreamUnredactor(this, turnRedactions);
  }

  private recordOutboundRedaction(
    entry: SecretEntry,
    count: number,
    turnRedactions: Map<string, RedactionEvent>
  ): void {
    entry.totalRedactions += count;
    const existing = turnRedactions.get(entry.placeholder);
    if (existing) {
      existing.outboundCount += count;
    } else {
      turnRedactions.set(entry.placeholder, {
        id: entry.id,
        category: entry.category,
        label: entry.label,
        source: entry.source,
        maskedPreview: entry.maskedPreview,
        placeholder: entry.placeholder,
        outboundCount: count,
        inboundRestoredCount: 0
      });
    }
  }
}

/**
 * Computes the length of the longest trailing suffix of `text` that could be
 * the start of a `__SHUNT_SECRET_<CAT>_<NN>__` placeholder.
 */
function findTrailingPlaceholderPrefixLength(text: string): number {
  const maxHold = 64;
  const searchStart = Math.max(0, text.length - maxHold);
  const window = text.slice(searchStart);

  // Check if any suffix of window is a prefix of PLACEHOLDER_PREFIX
  for (let i = 0; i < window.length; i += 1) {
    const suffix = window.slice(i);
    if (PLACEHOLDER_PREFIX.startsWith(suffix)) {
      return suffix.length;
    }
    if (
      suffix.startsWith(PLACEHOLDER_PREFIX) &&
      /^__SHUNT_SECRET_[A-Z0-9_]*$/.test(suffix) &&
      !suffix.endsWith("__")
    ) {
      return suffix.length;
    }
  }
  return 0;
}

/**
 * Boundary-aware streaming un-redactor for plain text streams.
 */
export class StreamTextUnredactor {
  private pending = "";

  constructor(
    private readonly vault: SecretVault,
    private readonly turnRedactions?: Map<string, RedactionEvent>
  ) {}

  push(chunk: string): string {
    if (!chunk) return "";
    const combined = this.pending + chunk;
    const { restored } = this.vault.restoreString(combined, this.turnRedactions);
    const holdLen = findTrailingPlaceholderPrefixLength(restored);
    if (holdLen > 0) {
      this.pending = restored.slice(restored.length - holdLen);
      return restored.slice(0, restored.length - holdLen);
    }
    this.pending = "";
    return restored;
  }

  flush(): string {
    if (!this.pending) return "";
    const { restored } = this.vault.restoreString(
      this.pending,
      this.turnRedactions
    );
    this.pending = "";
    return restored;
  }
}

interface TextFieldSlot {
  get: (obj: Record<string, unknown>) => string | null;
  set: (obj: Record<string, unknown>, value: string) => void;
}

const SSE_DELTA_SLOTS: TextFieldSlot[] = [
  // Anthropic text_delta: { delta: { text: "..." } }
  {
    get: (obj) => {
      const delta = obj["delta"];
      if (delta && typeof delta === "object" && typeof (delta as Record<string, unknown>)["text"] === "string") {
        return (delta as Record<string, unknown>)["text"] as string;
      }
      return null;
    },
    set: (obj, value) => {
      const delta = obj["delta"] as Record<string, unknown>;
      delta["text"] = value;
    }
  },
  // Anthropic input_json_delta: { delta: { partial_json: "..." } }
  {
    get: (obj) => {
      const delta = obj["delta"];
      if (delta && typeof delta === "object" && typeof (delta as Record<string, unknown>)["partial_json"] === "string") {
        return (delta as Record<string, unknown>)["partial_json"] as string;
      }
      return null;
    },
    set: (obj, value) => {
      const delta = obj["delta"] as Record<string, unknown>;
      delta["partial_json"] = value;
    }
  },
  // OpenAI Chat Completions text delta: { choices: [{ delta: { content: "..." } }] }
  {
    get: (obj) => {
      const choices = obj["choices"];
      if (Array.isArray(choices) && choices.length > 0) {
        const first = choices[0] as Record<string, unknown> | undefined;
        const delta = first?.["delta"] as Record<string, unknown> | undefined;
        if (typeof delta?.["content"] === "string") {
          return delta["content"];
        }
      }
      return null;
    },
    set: (obj, value) => {
      const choices = obj["choices"] as Array<Record<string, unknown>>;
      const delta = choices[0]?.["delta"] as Record<string, unknown>;
      delta["content"] = value;
    }
  },
  // OpenAI Chat Completions tool_calls arguments delta
  {
    get: (obj) => {
      const choices = obj["choices"];
      if (Array.isArray(choices) && choices.length > 0) {
        const first = choices[0] as Record<string, unknown> | undefined;
        const delta = first?.["delta"] as Record<string, unknown> | undefined;
        const toolCalls = delta?.["tool_calls"];
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          const fn = (toolCalls[0] as Record<string, unknown>)?.["function"] as
            | Record<string, unknown>
            | undefined;
          if (typeof fn?.["arguments"] === "string") {
            return fn["arguments"];
          }
        }
      }
      return null;
    },
    set: (obj, value) => {
      const choices = obj["choices"] as Array<Record<string, unknown>>;
      const delta = choices[0]?.["delta"] as Record<string, unknown>;
      const toolCalls = delta["tool_calls"] as Array<Record<string, unknown>>;
      const fn = toolCalls[0]?.["function"] as Record<string, unknown>;
      fn["arguments"] = value;
    }
  },
  // OpenAI Responses API delta: { type: "response.output_text.delta", delta: "..." }
  {
    get: (obj) => (typeof obj["delta"] === "string" ? obj["delta"] : null),
    set: (obj, value) => {
      obj["delta"] = value;
    }
  },
  // Gemini candidates[0].content.parts[0].text
  {
    get: (obj) => {
      const candidates = obj["candidates"];
      if (Array.isArray(candidates) && candidates.length > 0) {
        const content = (candidates[0] as Record<string, unknown>)?.["content"] as
          | Record<string, unknown>
          | undefined;
        const parts = content?.["parts"];
        if (Array.isArray(parts) && parts.length > 0) {
          const first = parts[0] as Record<string, unknown> | undefined;
          if (typeof first?.["text"] === "string") {
            return first["text"];
          }
        }
      }
      return null;
    },
    set: (obj, value) => {
      const candidates = obj["candidates"] as Array<Record<string, unknown>>;
      const content = candidates[0]?.["content"] as Record<string, unknown>;
      const parts = content["parts"] as Array<Record<string, unknown>>;
      const first = parts[0];
      if (first) {
        first["text"] = value;
      }
    }
  }
];

/**
 * SSE-aware streaming un-redactor that safely restores placeholders even when
 * a placeholder token is split across multiple consecutive SSE JSON delta events.
 */
export class SseStreamUnredactor {
  private sseBuffer = "";
  private activeSlotIndex: number | null = null;
  private textUnredactor: StreamTextUnredactor;
  private lastDeltaTemplate: {
    prefixLines: string[];
    parsedObj: Record<string, unknown>;
    slotIndex: number;
    separator: string;
  } | null = null;

  constructor(
    private readonly vault: SecretVault,
    private readonly turnRedactions?: Map<string, RedactionEvent>
  ) {
    this.textUnredactor = new StreamTextUnredactor(vault, turnRedactions);
  }

  push(chunk: string): string {
    if (!chunk) return "";
    this.sseBuffer += chunk;
    let out = "";

    // Split on SSE event boundaries (\r\n\r\n or \n\n)
    const boundaryRegex = /\r?\n\r?\n/;
    while (true) {
      const match = boundaryRegex.exec(this.sseBuffer);
      if (!match || match.index === undefined) break;
      const rawEvent = this.sseBuffer.slice(0, match.index);
      const separator = match[0];
      this.sseBuffer = this.sseBuffer.slice(match.index + separator.length);
      out += this.processEvent(rawEvent, separator);
    }

    return out;
  }

  flush(): string {
    let out = "";
    if (this.sseBuffer.length > 0) {
      out += this.processEvent(this.sseBuffer, "");
      this.sseBuffer = "";
    }
    const leftover = this.flushPendingText();
    if (leftover) {
      out += leftover;
    }
    return out;
  }

  private flushPendingText(): string {
    const flushed = this.textUnredactor.flush();
    if (!flushed) return "";
    if (!this.lastDeltaTemplate) return "";
    const { prefixLines, parsedObj, slotIndex, separator } = this.lastDeltaTemplate;
    const slot = SSE_DELTA_SLOTS[slotIndex];
    if (!slot) return "";
    const cloned = structuredClone(parsedObj);
    slot.set(cloned, flushed);
    const lines = [...prefixLines, `data: ${JSON.stringify(cloned)}`];
    this.lastDeltaTemplate = null;
    this.activeSlotIndex = null;
    return lines.join("\n") + (separator || "\n\n");
  }

  private processEvent(rawEvent: string, separator: string): string {
    const lines = rawEvent.split(/\r?\n/);
    const dataLines: string[] = [];
    const prefixLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      } else {
        prefixLines.push(line);
      }
    }

    if (dataLines.length === 0) {
      return this.flushPendingText() + rawEvent + separator;
    }

    const dataStr = dataLines.join("\n");
    if (dataStr === "[DONE]") {
      return this.flushPendingText() + rawEvent + separator;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      const { restored } = this.vault.restoreString(rawEvent, this.turnRedactions);
      return this.flushPendingText() + restored + separator;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return this.flushPendingText() + rawEvent + separator;
    }

    const obj = parsed as Record<string, unknown>;
    let matchedSlotIndex = -1;
    let deltaText: string | null = null;
    for (let i = 0; i < SSE_DELTA_SLOTS.length; i += 1) {
      const val = SSE_DELTA_SLOTS[i]?.get(obj);
      if (val !== null && val !== undefined) {
        matchedSlotIndex = i;
        deltaText = val;
        break;
      }
    }

    if (matchedSlotIndex === -1 || deltaText === null) {
      // Non-text SSE event (e.g., message_delta, content_block_stop): flush any held text first
      const flushedPrefix = this.flushPendingText();
      const { restored } = this.vault.restoreJsonValue(obj, this.turnRedactions);
      const rebuilt = [...prefixLines, `data: ${JSON.stringify(restored)}`].join("\n");
      return flushedPrefix + rebuilt + separator;
    }

    // If switching delta field type (e.g. text -> tool JSON), flush previous field buffer first
    let emittedBefore = "";
    if (this.activeSlotIndex !== null && this.activeSlotIndex !== matchedSlotIndex) {
      emittedBefore = this.flushPendingText();
    }

    this.activeSlotIndex = matchedSlotIndex;
    this.lastDeltaTemplate = {
      prefixLines,
      parsedObj: structuredClone(obj),
      slotIndex: matchedSlotIndex,
      separator
    };

    const emittedText = this.textUnredactor.push(deltaText);
    if (emittedText.length === 0 && deltaText.length > 0) {
      // Holding a partial placeholder prefix until the next chunk arrives
      return emittedBefore;
    }

    const slot = SSE_DELTA_SLOTS[matchedSlotIndex];
    if (slot) {
      slot.set(obj, emittedText);
    }
    const rebuilt = [...prefixLines, `data: ${JSON.stringify(obj)}`].join("\n");
    return emittedBefore + rebuilt + separator;
  }
}
