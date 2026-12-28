export type ProviderName = "anthropic" | "openai" | "gemini" | "unknown";

export type ContextBucket =
  | "system"
  | "tools"
  | "history"
  | "tool_results"
  | "user";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimated?: boolean;
}

export interface CostBreakdown {
  inputUsd: number;
  outputUsd: number;
  cacheReadUsd: number;
  cacheWriteUsd: number;
  totalUsd: number;
  savedByCacheUsd: number;
  knownPricing: boolean;
}

export interface RedactionEvent {
  id: string;
  category: string;
  label: string;
  source: "env" | "pattern";
  maskedPreview: string;
  placeholder: string;
  outboundCount: number;
  inboundRestoredCount: number;
}

export interface ArmedSecretSummary {
  id: string;
  category: string;
  label: string;
  source: "env" | "pattern";
  maskedPreview: string;
  placeholder: string;
  totalRedactions: number;
  totalRestorations: number;
}

export interface ContextSegment {
  id: string;
  bucket: ContextBucket;
  label: string;
  tokens: number;
  chars: number;
  hash: string;
  preview: string;
  fullText: string;
}

export interface ContextBreakdown {
  totalTokens: number;
  buckets: Record<ContextBucket, number>;
  segments: ContextSegment[];
}

export interface DiffLine {
  type: "context" | "add" | "remove";
  text: string;
}

export interface ContextDiffItem {
  bucket: ContextBucket;
  label: string;
  change: "added" | "removed" | "modified";
  deltaTokens: number;
  beforeTokens: number;
  afterTokens: number;
  preview: string;
  lines?: DiffLine[];
}

export type CacheStatus =
  | "first_turn"
  | "cache_hit"
  | "cache_miss"
  | "cache_broken"
  | "unknown";

export interface ToolSchemaDrift {
  reordered: boolean;
  addedTools: string[];
  removedTools: string[];
  modifiedTools: string[];
  reorderedPreview?: string;
}

export interface CacheBreakDiagnosis {
  status: CacheStatus;
  cacheHitRatio: number;
  matchedPrefixTokens: number;
  invalidatedTokens: number;
  estimatedPenaltyUsd: number;
  breakLocation?: string;
  reason?: string;
  diffLines?: DiffLine[];
  toolDrift?: ToolSchemaDrift;
}

export interface ContextDiffReport {
  previousTurnId: string | null;
  deltaTokens: number;
  breakdown: ContextBreakdown;
  items: ContextDiffItem[];
  largestGrowth?: {
    label: string;
    bucket: ContextBucket;
    deltaTokens: number;
  };
  cacheDiagnosis: CacheBreakDiagnosis;
}

export interface ToolCallInfo {
  id?: string;
  name: string;
  argumentsPreview: string;
  argumentsHash: string;
  rawArguments: string;
}

export type FirewallRule =
  | "budget_cap"
  | "loop_exact"
  | "loop_oscillation"
  | "kill_switch"
  | "manual_block";

export interface FirewallDecision {
  action: "allow" | "block" | "hold";
  rule?: FirewallRule;
  reason?: string;
  details?: Record<string, string | number>;
}

export interface PendingTurn {
  id: string;
  turnNumber: number;
  timestamp: number;
  provider: ProviderName;
  model: string;
  path: string;
  estimatedInputTokens: number;
  redactionCount: number;
  toolCallSummary: string;
  requestPreview: string;
  requestBodySanitized: unknown;
}

export type TurnStatus =
  | "streaming"
  | "completed"
  | "blocked"
  | "error"
  | "replayed";

export interface TurnRecord {
  id: string;
  sessionId: string;
  turnNumber: number;
  timestamp: number;
  provider: ProviderName;
  method: string;
  path: string;
  endpointLabel: string;
  model: string;
  stream: boolean;
  status: TurnStatus;
  httpStatus: number;
  ttftMs: number | null;
  latencyMs: number;
  usage: TokenUsage;
  cost: CostBreakdown;
  redactions: RedactionEvent[];
  contextDiff: ContextDiffReport;
  requestToolCalls: ToolCallInfo[];
  responseToolCalls: ToolCallInfo[];
  responseText: string;
  thinkingText: string;
  stopReason: string | null;
  firewall: FirewallDecision;
  requestHash: string;
  replayedFromTurnId?: string;
  errorMessage?: string;
  requestSanitized: unknown;
  responseSanitized: unknown;
  rawSseChunks?: string[];
  rawResponseBody?: string;
  rawResponseContentType?: string;
}

export interface FirewallConfig {
  budgetCapUsd: number | null;
  loopMaxRepeats: number;
  loopWindowSize: number;
  killSwitchActive: boolean;
  breakNextTurn: boolean;
  redactEnvSecrets: boolean;
  redactPatternSecrets: boolean;
  replayMode: boolean;
  replaySessionId: string | null;
}

export interface SessionSummary {
  id: string;
  startedAt: number;
  label: string;
  turnCount: number;
  totalUsd: number;
  savedByCacheUsd: number;
  totalTokens: number;
  blockedCount: number;
  redactedCount: number;
  cacheBrokenCount: number;
  active: boolean;
}

export interface ShuntStateSnapshot {
  sessionId: string;
  proxyPort: number;
  proxyHost: string;
  upstreams: {
    anthropic: string;
    openai: string;
    gemini: string;
  };
  config: FirewallConfig;
  totals: {
    turnCount: number;
    completedCount: number;
    blockedCount: number;
    replayedCount: number;
    totalUsd: number;
    savedByCacheUsd: number;
    estimatedSavedByBlocksUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCacheReadTokens: number;
    totalCacheWriteTokens: number;
    cacheHitRatio: number;
    totalRedactions: number;
    totalRestorations: number;
  };
  armedSecrets: ArmedSecretSummary[];
  pendingTurns: PendingTurn[];
  sessions: SessionSummary[];
  turns: TurnRecord[];
}

export type ShuntEvent =
  | { type: "snapshot"; payload: ShuntStateSnapshot }
  | { type: "turn_started"; payload: TurnRecord }
  | { type: "turn_updated"; payload: TurnRecord }
  | { type: "turn_completed"; payload: TurnRecord }
  | { type: "pending_added"; payload: PendingTurn }
  | { type: "pending_resolved"; payload: { id: string; approved: boolean } }
  | { type: "config_updated"; payload: FirewallConfig }
  | { type: "session_changed"; payload: ShuntStateSnapshot };
