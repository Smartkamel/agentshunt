import type {
  FirewallConfig,
  FirewallDecision,
  PendingTurn,
  ProviderName,
  ToolCallInfo
} from "./types.js";

interface RecentSignature {
  turnNumber: number;
  requestHash: string;
  toolSignatures: string[];
}

interface PendingResolver {
  pending: PendingTurn;
  resolve: (decision: { approved: boolean; reason?: string }) => void;
}

export class RuntimeFirewall {
  private config: FirewallConfig;
  private recentHistory: RecentSignature[] = [];
  private readonly pendingQueue = new Map<string, PendingResolver>();

  constructor(initialConfig?: Partial<FirewallConfig>) {
    this.config = {
      budgetCapUsd: initialConfig?.budgetCapUsd ?? null,
      loopMaxRepeats: initialConfig?.loopMaxRepeats ?? 3,
      loopWindowSize: initialConfig?.loopWindowSize ?? 8,
      killSwitchActive: initialConfig?.killSwitchActive ?? false,
      breakNextTurn: initialConfig?.breakNextTurn ?? false,
      redactEnvSecrets: initialConfig?.redactEnvSecrets ?? true,
      redactPatternSecrets: initialConfig?.redactPatternSecrets ?? true,
      replayMode: initialConfig?.replayMode ?? false,
      replaySessionId: initialConfig?.replaySessionId ?? null
    };
  }

  getConfig(): FirewallConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<FirewallConfig>): FirewallConfig {
    this.config = {
      ...this.config,
      ...patch
    };
    return this.getConfig();
  }

  resetHistory(): void {
    this.recentHistory = [];
  }

  evaluateOutbound(params: {
    sessionSpendUsd: number;
    requestHash: string;
    latestToolCalls: ToolCallInfo[];
    turnNumber: number;
  }): FirewallDecision {
    // 1. Hard Kill Switch
    if (this.config.killSwitchActive) {
      return {
        action: "block",
        rule: "kill_switch",
        reason:
          "AgentShunt kill switch is engaged. Disarm the circuit breaker in DevTools to allow outgoing requests."
      };
    }

    // 2. Session Budget Cap
    if (
      this.config.budgetCapUsd !== null &&
      this.config.budgetCapUsd >= 0 &&
      params.sessionSpendUsd >= this.config.budgetCapUsd
    ) {
      return {
        action: "block",
        rule: "budget_cap",
        reason: `Session spend ($${params.sessionSpendUsd.toFixed(4)}) reached budget cap ($${this.config.budgetCapUsd.toFixed(2)}). Raise the cap in AgentShunt DevTools to continue.`,
        details: {
          currentSpendUsd: Number(params.sessionSpendUsd.toFixed(6)),
          budgetCapUsd: this.config.budgetCapUsd
        }
      };
    }

    // 3. Runaway Loop Detector (identical retries OR repeated tool-call patterns OR A->B->A->B oscillation)
    const loopDecision = this.detectLoop(params.requestHash, params.latestToolCalls);
    if (loopDecision) {
      return loopDecision;
    }

    // 4. Interactive Breakpoint ("Break next turn")
    if (this.config.breakNextTurn) {
      return {
        action: "hold",
        reason: "Paused by AgentShunt breakpoint for live inspection."
      };
    }

    return { action: "allow" };
  }

  recordAllowedTurn(
    turnNumber: number,
    requestHash: string,
    toolCalls: ToolCallInfo[]
  ): void {
    const toolSignatures = toolCalls.map((t) => `${t.name}:${t.argumentsHash}`);
    this.recentHistory.push({ turnNumber, requestHash, toolSignatures });
    if (this.recentHistory.length > this.config.loopWindowSize) {
      this.recentHistory.shift();
    }
  }

  /**
   * Also records tool calls emitted in the assistant response so consecutive agent turns
   * repeating the same tool call are caught immediately on the next outbound request.
   */
  recordResponseToolCalls(turnNumber: number, toolCalls: ToolCallInfo[]): void {
    if (toolCalls.length === 0) return;
    const entry = this.recentHistory.find((r) => r.turnNumber === turnNumber);
    const sigs = toolCalls.map((t) => `${t.name}:${t.argumentsHash}`);
    if (entry) {
      entry.toolSignatures = sigs;
    } else {
      this.recentHistory.push({
        turnNumber,
        requestHash: "",
        toolSignatures: sigs
      });
      if (this.recentHistory.length > this.config.loopWindowSize) {
        this.recentHistory.shift();
      }
    }
  }

  private detectLoop(
    requestHash: string,
    latestToolCalls: ToolCallInfo[]
  ): FirewallDecision | null {
    const maxRepeats = this.config.loopMaxRepeats;
    if (maxRepeats <= 1 || this.recentHistory.length === 0) {
      return null;
    }

    // Check A: Exact same request payload hash repeating consecutively
    let consecutiveSameHash = 0;
    for (let i = this.recentHistory.length - 1; i >= 0; i -= 1) {
      if (this.recentHistory[i]?.requestHash === requestHash) {
        consecutiveSameHash += 1;
      } else {
        break;
      }
    }
    if (consecutiveSameHash + 1 >= maxRepeats) {
      return {
        action: "block",
        rule: "loop_exact",
        reason: `Identical request repeated ${consecutiveSameHash + 1} times in a row. Circuit breaker tripped to stop runaway spend.`,
        details: {
          repeats: consecutiveSameHash + 1,
          threshold: maxRepeats
        }
      };
    }

    // Check B: Trailing tool-call signature repeated across consecutive turns
    // Look at the most recent tool call in the conversation or the recent assistant responses
    const currentToolSig =
      latestToolCalls.length > 0
        ? `${latestToolCalls[latestToolCalls.length - 1]!.name}:${latestToolCalls[latestToolCalls.length - 1]!.argumentsHash}`
        : null;

    const historyToolSigs = this.recentHistory
      .map((h) =>
        h.toolSignatures.length > 0
          ? h.toolSignatures[h.toolSignatures.length - 1]!
          : null
      )
      .filter((s): s is string => s !== null);

    // Count trailing identical tool calls in recent history + current request's newest tool call
    const sequence = [...historyToolSigs];
    if (currentToolSig && sequence[sequence.length - 1] !== currentToolSig) {
      sequence.push(currentToolSig);
    }

    if (sequence.length >= maxRepeats) {
      const last = sequence[sequence.length - 1]!;
      let streak = 1;
      for (let i = sequence.length - 2; i >= 0; i -= 1) {
        if (sequence[i] === last) {
          streak += 1;
        } else {
          break;
        }
      }
      if (streak >= maxRepeats) {
        const toolName = last.split(":")[0] ?? "tool";
        return {
          action: "block",
          rule: "loop_exact",
          reason: `Runaway tool loop detected: "${toolName}" called with identical arguments ${streak} times consecutively. Circuit breaker tripped.`,
          details: {
            tool: toolName,
            repeats: streak,
            threshold: maxRepeats
          }
        };
      }
    }

    // Check C: Oscillating A -> B -> A -> B cycle (4+ steps alternating between 2 identical calls)
    if (sequence.length >= 4) {
      const a = sequence[sequence.length - 4]!;
      const b = sequence[sequence.length - 3]!;
      const c = sequence[sequence.length - 2]!;
      const d = sequence[sequence.length - 1]!;
      if (a !== b && a === c && b === d) {
        const toolA = a.split(":")[0] ?? "toolA";
        const toolB = b.split(":")[0] ?? "toolB";
        return {
          action: "block",
          rule: "loop_oscillation",
          reason: `Oscillating loop detected (${toolA} -> ${toolB} -> ${toolA} -> ${toolB}). Circuit breaker tripped.`,
          details: {
            toolA,
            toolB
          }
        };
      }
    }

    return null;
  }

  holdPendingTurn(pending: PendingTurn): Promise<{ approved: boolean; reason?: string }> {
    // Auto-clear one-shot breakpoint so user doesn't get stuck unless they re-arm it
    this.config.breakNextTurn = false;
    return new Promise((resolve) => {
      this.pendingQueue.set(pending.id, { pending, resolve });
    });
  }

  resolvePendingTurn(id: string, approved: boolean, reason?: string): boolean {
    const item = this.pendingQueue.get(id);
    if (!item) return false;
    this.pendingQueue.delete(id);
    item.resolve({ approved, reason });
    return true;
  }

  getPendingTurns(): PendingTurn[] {
    return Array.from(this.pendingQueue.values()).map((entry) => entry.pending);
  }

  rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pendingQueue.entries()) {
      this.pendingQueue.delete(id);
      entry.resolve({ approved: false, reason });
    }
  }
}

/**
 * Formats a blocked firewall error in the exact error envelope expected by the client SDK.
 */
export function formatProviderBlockResponse(
  provider: ProviderName,
  decision: FirewallDecision
): { statusCode: number; body: Record<string, unknown> } {
  const statusCode = decision.rule === "budget_cap" ? 402 : 429;
  const message = `[AgentShunt Firewall: ${decision.rule ?? "blocked"}] ${decision.reason ?? "Request blocked by local firewall."}`;

  if (provider === "anthropic") {
    return {
      statusCode,
      body: {
        type: "error",
        error: {
          type: "rate_limit_error",
          message
        }
      }
    };
  }

  if (provider === "gemini") {
    return {
      statusCode,
      body: {
        error: {
          code: statusCode,
          message,
          status: "RESOURCE_EXHAUSTED"
        }
      }
    };
  }

  return {
    statusCode,
    body: {
      error: {
        message,
        type: "agentshunt_firewall_block",
        code: decision.rule ?? "blocked"
      }
    }
  };
}
