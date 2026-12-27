import { describe, expect, test } from "bun:test";
import { formatProviderBlockResponse, RuntimeFirewall } from "../src/firewall.js";
import type { ToolCallInfo } from "../src/types.js";

function makeTool(name: string, args: string): ToolCallInfo {
  return {
    name,
    rawArguments: args,
    argumentsPreview: args,
    argumentsHash: `${name}_${args}`
  };
}

describe("RuntimeFirewall", () => {
  test("blocks immediately when kill switch is active", () => {
    const fw = new RuntimeFirewall({ killSwitchActive: true });
    const d = fw.evaluateOutbound({
      sessionSpendUsd: 0,
      requestHash: "abc",
      latestToolCalls: [],
      turnNumber: 1
    });
    expect(d.action).toBe("block");
    expect(d.rule).toBe("kill_switch");
  });

  test("enforces hard session budget cap and formats HTTP 402 error", () => {
    const fw = new RuntimeFirewall({ budgetCapUsd: 1.5 });
    const ok = fw.evaluateOutbound({
      sessionSpendUsd: 1.2,
      requestHash: "h1",
      latestToolCalls: [],
      turnNumber: 1
    });
    expect(ok.action).toBe("allow");

    const blocked = fw.evaluateOutbound({
      sessionSpendUsd: 1.52,
      requestHash: "h2",
      latestToolCalls: [],
      turnNumber: 2
    });
    expect(blocked.action).toBe("block");
    expect(blocked.rule).toBe("budget_cap");

    const formatted = formatProviderBlockResponse("anthropic", blocked);
    expect(formatted.statusCode).toBe(402);
    expect(formatted.body["type"]).toBe("error");
  });

  test("trips circuit breaker on consecutive identical tool calls", () => {
    const fw = new RuntimeFirewall({ loopMaxRepeats: 3 });
    const call = makeTool("run_tests", '{"suite":"billing"}');

    fw.recordAllowedTurn(1, "h1", []);
    fw.recordResponseToolCalls(1, [call]);

    fw.recordAllowedTurn(2, "h2", [call]);
    fw.recordResponseToolCalls(2, [call]);

    const turn3 = fw.evaluateOutbound({
      sessionSpendUsd: 0.1,
      requestHash: "h3",
      latestToolCalls: [call],
      turnNumber: 3
    });
    expect(turn3.action).toBe("allow");
    fw.recordAllowedTurn(3, "h3", [call]);
    fw.recordResponseToolCalls(3, [call]);

    // After 3 consecutive identical tool calls, Turn 4 must trip!
    const turn4 = fw.evaluateOutbound({
      sessionSpendUsd: 0.12,
      requestHash: "h4",
      latestToolCalls: [call],
      turnNumber: 4
    });
    expect(turn4.action).toBe("block");
    expect(turn4.rule).toBe("loop_exact");
  });

  test("detects oscillating A -> B -> A -> B tool loop", () => {
    const fw = new RuntimeFirewall({ loopMaxRepeats: 3 });
    const toolA = makeTool("read_file", '{"path":"a.ts"}');
    const toolB = makeTool("edit_file", '{"path":"a.ts"}');

    fw.recordAllowedTurn(1, "h1", [toolA]);
    fw.recordAllowedTurn(2, "h2", [toolB]);
    fw.recordAllowedTurn(3, "h3", [toolA]);
    fw.recordAllowedTurn(4, "h4", [toolB]);

    const turn5 = fw.evaluateOutbound({
      sessionSpendUsd: 0.05,
      requestHash: "h5",
      latestToolCalls: [toolB],
      turnNumber: 5
    });
    expect(turn5.action).toBe("block");
    expect(turn5.rule).toBe("loop_oscillation");
  });

  test("holds and resolves live breakpoint turns cleanly", async () => {
    const fw = new RuntimeFirewall({ breakNextTurn: true });
    const decision = fw.evaluateOutbound({
      sessionSpendUsd: 0,
      requestHash: "h1",
      latestToolCalls: [],
      turnNumber: 1
    });
    expect(decision.action).toBe("hold");

    const waitPromise = fw.holdPendingTurn({
      id: "turn_hold_1",
      turnNumber: 1,
      timestamp: Date.now(),
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      path: "/v1/messages",
      estimatedInputTokens: 500,
      redactionCount: 0,
      toolCallSummary: "prompt",
      requestPreview: "hello",
      requestBodySanitized: {}
    });

    // One-shot breakpoint auto-clears
    expect(fw.getConfig().breakNextTurn).toBe(false);
    expect(fw.getPendingTurns().length).toBe(1);

    const resolved = fw.resolvePendingTurn("turn_hold_1", true);
    expect(resolved).toBe(true);
    const verdict = await waitPromise;
    expect(verdict.approved).toBe(true);
  });
});
