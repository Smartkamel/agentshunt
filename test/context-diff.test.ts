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

  test("detects MCP / tool schema reordering that busts prompt cache", () => {
    const toolA = {
      name: "mcp_github_list_prs",
      description: "List pull requests in a repository with filtering and pagination. ".repeat(12),
      input_schema: { type: "object", properties: { repo: { type: "string" } } }
    };
    const toolB = {
      name: "mcp_postgres_query",
      description: "Run a read only SQL query against the analytics database safely. ".repeat(12),
      input_schema: { type: "object", properties: { sql: { type: "string" } } }
    };

    const turn1 = normalizeRequest("anthropic", "/v1/messages", {
      model: "claude-sonnet-4-6",
      system: largeSystem,
      tools: [toolA, toolB],
      messages: [{ role: "user", content: "Check open PRs." }]
    });

    // Exact same tools, only reordered
    const turn2 = normalizeRequest("anthropic", "/v1/messages", {
      model: "claude-sonnet-4-6",
      system: largeSystem,
      tools: [toolB, toolA],
      messages: [
        { role: "user", content: "Check open PRs." },
        { role: "assistant", content: "Checking now." },
        { role: "user", content: "Now check query latency." }
      ]
    });

    const report = computeContextDiff(
      { id: "turn_1", segments: turn1.segments },
      turn2.segments,
      "claude-sonnet-4-6"
    );

    expect(report.cacheDiagnosis.status).toBe("cache_broken");
    expect(report.cacheDiagnosis.toolDrift?.reordered).toBe(true);
    expect(report.cacheDiagnosis.toolDrift?.addedTools).toEqual([]);
    expect(report.cacheDiagnosis.toolDrift?.removedTools).toEqual([]);
    expect(report.cacheDiagnosis.toolDrift?.modifiedTools).toEqual([]);
    expect(report.cacheDiagnosis.reason).toContain("reordered");
  });

  test("distinguishes added and modified tool schemas on OpenAI format", () => {
    const turn1 = normalizeRequest("openai", "/v1/chat/completions", {
      model: "gpt-5",
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read local file contents. ".repeat(20),
            parameters: { type: "object", properties: { path: { type: "string" } } }
          }
        }
      ],
      messages: [{ role: "user", content: "Inspect index.ts" }]
    });

    const turn2 = normalizeRequest("openai", "/v1/chat/completions", {
      model: "gpt-5",
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read local file contents with line range. ".repeat(20),
            parameters: { type: "object", properties: { path: { type: "string" } } }
          }
        },
        {
          type: "function",
          function: {
            name: "run_tests",
            description: "Run test suite",
            parameters: { type: "object", properties: {} }
          }
        }
      ],
      messages: [
        { role: "user", content: "Inspect index.ts" },
        { role: "assistant", content: "Done." }
      ]
    });

    const report = computeContextDiff(
      { id: "turn_1", segments: turn1.segments },
      turn2.segments,
      "gpt-5"
    );

    expect(report.cacheDiagnosis.toolDrift?.addedTools).toEqual(["run_tests"]);
    expect(report.cacheDiagnosis.toolDrift?.modifiedTools).toEqual(["read_file"]);
    expect(report.cacheDiagnosis.toolDrift?.reordered).toBe(false);
  });
});
