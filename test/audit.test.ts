import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditLogs,
  formatAuditReportTerminal,
  formatAuditShareCard,
  renderAuditReportHtml,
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

      // Interactive single-file HTML report (full local mode)
      const htmlFull = renderAuditReportHtml(report, {
        generatedAt: "2026-12-31T15:00:00.000Z"
      });
      expect(htmlFull).toContain("<!DOCTYPE html>");
      expect(htmlFull).toContain("AgentShunt Local Session Audit Report");
      expect(htmlFull).toContain("run_tests");
      expect(htmlFull).toContain("session-demo");
      expect(htmlFull).not.toContain(fakeStripe);

      // Privacy-safe HTML report omits file paths, session filenames, and secret previews
      const htmlPrivacy = renderAuditReportHtml(report, {
        privacySafe: true,
        generatedAt: "2026-12-31T15:00:00.000Z"
      });
      expect(htmlPrivacy).toContain("Privacy Safe Mode");
      expect(htmlPrivacy).toContain("Session #1");
      expect(htmlPrivacy).not.toContain(fakeStripe);
      expect(htmlPrivacy).not.toContain("session-demo");
      expect(htmlPrivacy).not.toContain(tmpDir);
      expect(htmlPrivacy).toContain("[omitted in privacy mode]");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("renderAuditReportHtml escapes XSS payloads in session labels and tool names", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-xss-"));
    const logFile = path.join(tmpDir, "xss.jsonl");
    const malicious = "</script><img src=x onerror=alert(1)>";
    const lines = [
      JSON.stringify({ _meta: true, label: `proj-${malicious}` }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-31T10:00:00.000Z",
        message: {
          id: "m1",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: "tool_use", name: malicious, input: { a: 1 } }]
        }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-31T10:00:10.000Z",
        message: {
          id: "m2",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: "tool_use", name: malicious, input: { a: 1 } }]
        }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-31T10:00:20.000Z",
        message: {
          id: "m3",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: "tool_use", name: malicious, input: { a: 1 } }]
        }
      })
    ];
    fs.writeFileSync(logFile, lines.join("\n") + "\n", "utf8");
    try {
      const report = auditLogs(logFile);
      const html = renderAuditReportHtml(report);
      expect(html).not.toContain("<img src=x onerror=alert(1)>");
      expect(html).not.toContain("</script><img");
      expect(html).toContain("&lt;/script&gt;&lt;img");
      expect(html).toContain("\\u003c/script\\u003e");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("CLI report command writes single-file HTML report with --no-open", () => {
    const cliPath = path.resolve(import.meta.dir, "..", "dist", "cli.js");
    expect(fs.existsSync(cliPath)).toBe(true);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-cli-report-"));
    const logFile = path.join(tmpDir, "s.jsonl");
    const outHtml = path.join(tmpDir, "out.html");
    fs.writeFileSync(
      logFile,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-31T11:00:00.000Z",
        message: {
          id: "m1",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 2000, output_tokens: 300, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0 },
          content: [{ type: "text", text: "ok" }]
        }
      }) + "\n",
      "utf8"
    );
    try {
      const res = spawnSync(
        process.execPath,
        [cliPath, "report", logFile, "--output", outHtml, "--privacy", "--no-open"],
        { encoding: "utf8" }
      );
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Saved interactive HTML report");
      expect(fs.existsSync(outHtml)).toBe(true);
      const html = fs.readFileSync(outHtml, "utf8");
      expect(html).toContain("<!DOCTYPE html>");
      expect(html).toContain("Privacy Safe Mode");
      expect(html).toContain("80.0%");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("separates head zero read breaks from partial tail cache drops", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-head-tail-"));
    const logFile = path.join(tmpDir, "head-tail.jsonl");
    const lines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2027-01-01T10:00:00.000Z",
        message: {
          id: "t1",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 40000 },
          content: [{ type: "text", text: "Turn 1 warm up" }]
        }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2027-01-01T10:01:00.000Z",
        message: {
          id: "t2",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 40000, cache_creation_input_tokens: 1500 },
          content: [{ type: "text", text: "Turn 2 warm hit" }]
        }
      }),
      // Turn 3: partial tail drop (head 18k still cached, 25k reprocessed)
      JSON.stringify({
        type: "assistant",
        timestamp: "2027-01-01T10:02:00.000Z",
        message: {
          id: "t3",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 18000, cache_creation_input_tokens: 25000 },
          content: [{ type: "text", text: "Turn 3 tail drop" }]
        }
      }),
      // Turn 4: full head zero read break
      JSON.stringify({
        type: "assistant",
        timestamp: "2027-01-01T10:03:00.000Z",
        message: {
          id: "t4",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 800, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 45000 },
          content: [{ type: "text", text: "Turn 4 head break" }]
        }
      })
    ];
    fs.writeFileSync(logFile, lines.join("\n") + "\n", "utf8");
    try {
      const report = auditLogs(logFile);
      expect(report.tailBreakCount).toBe(1);
      expect(report.prefixBreakCount).toBe(1);
      const tailInc = report.cacheIncidents.find((i) => i.kind === "tail_break");
      const headInc = report.cacheIncidents.find((i) => i.kind === "prefix_break");
      expect(tailInc?.breakDepth).toBe("tail");
      expect(tailInc?.previousCacheReadTokens).toBe(40000);
      expect(headInc?.breakDepth).toBe("head");
      const terminal = formatAuditReportTerminal(report);
      expect(terminal).toContain("[TAIL]");
      expect(terminal).toContain("Tail partial drops:");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("throws clean error on nonexistent explicit path", () => {
    expect(() => auditLogs("definitely_missing_dir_xyz_999")).toThrow(/not found/i);
  });
});
