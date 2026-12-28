import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditLogs,
  formatAuditReportTerminal,
  formatAuditShareCard,
  renderAuditShareSvg
} from "../src/audit.js";

describe("Offline Session Log Auditor (agentshunt audit)", () => {
  test("deduplicates Claude Code streaming entries, detects idle expiry, loops, and masked secrets", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-audit-"));
    const logFile = path.join(tmpDir, "session-demo.jsonl");
    const fakeStripe = ["sk", "live", "audit9948127731aBcDeFgH9921"].join("_");

    const lines = [
      // Turn 1 streamed twice with same message.id -> must deduplicate to final output_tokens=220
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-27T10:00:00.000Z",
        sessionId: "ses_claude_1",
        message: {
          id: "msg_01",
          model: "claude-sonnet-4-6",
          role: "assistant",
          usage: {
            input_tokens: 1200,
            output_tokens: 40,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 12000
          },
          content: [{ type: "text", text: "Starting..." }]
        }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-27T10:00:02.000Z",
        sessionId: "ses_claude_1",
        message: {
          id: "msg_01",
          model: "claude-sonnet-4-6",
          role: "assistant",
          usage: {
            input_tokens: 1200,
            output_tokens: 220,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 12000
          },
          content: [
            { type: "tool_use", name: "run_tests", input: { suite: "billing.spec.ts" } }
          ]
        }
      }),
      // Turn 2: 20 minutes later -> idle TTL expiry with 18,000 cold reload tokens + leaked key in tool text
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-27T10:20:00.000Z",
        message: {
          role: "user",
          content: `Crash trace leaked STRIPE_KEY=${fakeStripe}`
        }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-27T10:20:05.000Z",
        sessionId: "ses_claude_1",
        message: {
          id: "msg_02",
          model: "claude-sonnet-4-6",
          role: "assistant",
          usage: {
            input_tokens: 400,
            output_tokens: 180,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 18000
          },
          content: [
            { type: "tool_use", name: "run_tests", input: { suite: "billing.spec.ts" } }
          ]
        }
      }),
      // Turn 3: 30 seconds later -> warm cache hit, 3rd identical run_tests call -> triggers loop detection
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-27T10:20:35.000Z",
        sessionId: "ses_claude_1",
        message: {
          id: "msg_03",
          model: "claude-sonnet-4-6",
          role: "assistant",
          usage: {
            input_tokens: 300,
            output_tokens: 120,
            cache_read_input_tokens: 18400,
            cache_creation_input_tokens: 0
          },
          content: [
            { type: "tool_use", name: "run_tests", input: { suite: "billing.spec.ts" } }
          ]
        }
      }),
      // Turn 4: 15 seconds later -> active session mid-session prefix break (0 cache read, 20k reloaded)
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-27T10:20:50.000Z",
        sessionId: "ses_claude_1",
        message: {
          id: "msg_04",
          model: "claude-sonnet-4-6",
          role: "assistant",
          usage: {
            input_tokens: 20000,
            output_tokens: 90,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0
          },
          content: [{ type: "text", text: "Done." }]
        }
      })
    ];

    fs.writeFileSync(logFile, lines.join("\n") + "\n", "utf8");

    try {
      const report = auditLogs(logFile);
      expect(report.scannedFiles).toBe(1);
      expect(report.sessionsWithUsage).toBe(1);
      // 4 deduplicated turns (not 5!)
      expect(report.totalTurns).toBe(4);
      expect(report.idleExpiryCount).toBe(1);
      expect(report.prefixBreakCount).toBe(1);
      expect(report.wastedOnCacheUsd).toBeGreaterThan(0.1);
      expect(report.loopIncidents.length).toBe(1);
      expect(report.loopIncidents[0]?.toolName).toBe("run_tests");
      expect(report.loopIncidents[0]?.repeats).toBe(3);
      expect(report.secretSummaries.some((s) => s.category === "STRIPE")).toBe(true);

      const formatted = formatAuditReportTerminal(report);
      expect(formatted).toContain("AgentShunt Offline Session Audit");
      expect(formatted).toContain("[IDLE]");
      expect(formatted).toContain("[BREAK]");
      expect(formatted).toContain("[LOOP]");
      expect(formatted).toContain("[SECRET]");
      // Never leak the raw secret in formatted output
      expect(formatted).not.toContain(fakeStripe);

      // Share card and SVG must omit file paths, session labels, and all secret strings
      const shareCard = formatAuditShareCard(report);
      expect(shareCard).toContain("AgentShunt Session Audit");
      expect(shareCard).toContain("npx agentshunt audit --share");
      expect(shareCard).not.toContain(fakeStripe);
      expect(shareCard).not.toContain("session-demo");
      expect(shareCard).not.toContain(tmpDir);

      const shareSvg = renderAuditShareSvg(report);
      expect(shareSvg).toContain("<svg");
      expect(shareSvg).toContain("AGENTSHUNT SESSION AUDIT");
      expect(shareSvg).not.toContain(fakeStripe);
      expect(shareSvg).not.toContain("session-demo");
      expect(shareSvg).not.toContain(tmpDir);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("throws clean error on nonexistent explicit path", () => {
    expect(() => auditLogs("definitely_missing_dir_xyz_999")).toThrow(/not found/i);
  });
});
