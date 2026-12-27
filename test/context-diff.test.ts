import { describe, expect, test } from "bun:test";
import { computeContextDiff } from "../src/context-diff.js";
import { normalizeRequest } from "../src/providers.js";

describe("Context Diff & Prompt Cache Breakpoint Analyzer", () => {
  const largeSystem =
    "You are an autonomous coding agent.\n" +
    "Rule line repeated to exceed cache threshold.\n".repeat(40);

  test("marks pure append between turns as cache_hit with intact prefix", () => {
    const turn1 = normalizeRequest("anthropic", "/v1/messages", {
      model: "claude-sonnet-4-6",
      system: largeSystem,
      messages: [{ role: "user", content: "Inspect billing.ts" }]
    });

    const turn2 = normalizeRequest("anthropic", "/v1/messages", {
      model: "claude-sonnet-4-6",
      system: largeSystem,
      messages: [
        { role: "user", content: "Inspect billing.ts" },
        { role: "assistant", content: "Reading billing.ts now." },
        { role: "user", content: "Now run unit tests." }
      ]
    });

    const report = computeContextDiff(
      { id: "turn_1", segments: turn1.segments },
      turn2.segments,
      "claude-sonnet-4-6"
    );

    expect(report.cacheDiagnosis.status).toBe("cache_hit");
    expect(report.cacheDiagnosis.invalidatedTokens).toBe(0);
    expect(report.deltaTokens).toBeGreaterThan(0);
    expect(report.items.some((i) => i.change === "added")).toBe(true);
  });

  test("pinpoints exact system prompt mutation that breaks prompt cache", () => {
    const turn1 = normalizeRequest("anthropic", "/v1/messages", {
      model: "claude-sonnet-4-6",
      system: largeSystem + "Clock: 2026-12-27T10:00:00Z",
      messages: [
        { role: "user", content: "Read src/app.ts and check auth logic." }
      ]
    });

    const turn2 = normalizeRequest("anthropic", "/v1/messages", {
      model: "claude-sonnet-4-6",
      system: largeSystem + "Clock: 2026-12-27T10:01:12Z",
      messages: [
        { role: "user", content: "Read src/app.ts and check auth logic." },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_big",
              content: "x".repeat(20_000)
            }
          ]
        }
      ]
    });

    const report = computeContextDiff(
      { id: "turn_1", segments: turn1.segments },
      turn2.segments,
      "claude-sonnet-4-6"
    );

    expect(report.cacheDiagnosis.status).toBe("cache_broken");
    expect(report.cacheDiagnosis.breakLocation).toBe("system[0]");
    expect(report.cacheDiagnosis.invalidatedTokens).toBeGreaterThan(200);
    expect(report.cacheDiagnosis.estimatedPenaltyUsd).toBeGreaterThan(0);
    expect(
      report.cacheDiagnosis.diffLines?.some(
        (l) => l.type === "remove" && l.text.includes("10:00:00Z")
      )
    ).toBe(true);
    expect(
      report.cacheDiagnosis.diffLines?.some(
        (l) => l.type === "add" && l.text.includes("10:01:12Z")
      )
    ).toBe(true);

    // Largest growth must point directly to the huge tool_result dump
    expect(report.largestGrowth?.bucket).toBe("tool_results");
    expect(report.largestGrowth?.deltaTokens).toBeGreaterThan(4_000);
  });
});
