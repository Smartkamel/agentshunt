import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENTSHUNT_VERSION,
  MCP_TOOLS,
  handleMcpRequest
} from "../src/mcp.js";

function createSampleTranscript(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-mcp-test-"));
  const filePath = path.join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-28T10:00:00.000Z",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-6",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_creation_input_tokens: 12000,
          cache_read_input_tokens: 0
        },
        content: [{ type: "text", text: "Checking repository files" }]
      }
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-28T10:12:00.000Z",
      message: {
        id: "msg_2",
        model: "claude-sonnet-4-6",
        usage: {
          input_tokens: 500,
          output_tokens: 150,
          cache_creation_input_tokens: 13000,
          cache_read_input_tokens: 0
        },
        content: [{ type: "text", text: "Reloaded after idle gap" }]
      }
    })
  ];
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

describe("AgentShunt MCP server unit tests", () => {
  test("initialize negotiates protocolVersion and returns serverInfo", () => {
    const resp = handleMcpRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" }
    });
    expect(resp).not.toBeNull();
    expect(resp?.id).toBe(1);
    const result = resp?.result as Record<string, unknown>;
    expect(result["protocolVersion"]).toBe("2024-11-05");
    expect(result["serverInfo"]).toEqual({
      name: "agentshunt",
      version: AGENTSHUNT_VERSION
    });
  });

  test("notifications return null and ping returns empty object", () => {
    expect(
      handleMcpRequest({
        jsonrpc: "2.0",
        method: "notifications/initialized"
      })
    ).toBeNull();

    const ping = handleMcpRequest({ jsonrpc: "2.0", id: "p1", method: "ping" });
    expect(ping).toEqual({ jsonrpc: "2.0", id: "p1", result: {} });
  });

  test("tools/list exposes all 6 tools with valid inputSchema", () => {
    const resp = handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const result = resp?.result as { tools: typeof MCP_TOOLS };
    expect(result.tools.map((t) => t.name)).toEqual([
      "audit_coding_sessions",
      "list_cache_breaks",
      "scan_text_secrets",
      "check_mcp_schema_drift",
      "scrub_coding_sessions",
      "audit_mcp_servers"
    ]);
  });

  test("audit_coding_sessions and list_cache_breaks inspect JSONL logs", () => {
    const sampleFile = createSampleTranscript();
    try {
      const auditResp = handleMcpRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "audit_coding_sessions",
          arguments: { path: sampleFile, days: 0 }
        }
      });
      const auditResult = auditResp?.result as {
        content: Array<{ type: string; text: string }>;
      };
      expect(auditResult.content.length).toBe(2);
      const summary = JSON.parse(auditResult.content[1]!.text);
      expect(summary.totalTurns).toBe(2);
      expect(summary.idleExpiryCount).toBe(1);

      const breaksResp = handleMcpRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "list_cache_breaks",
          arguments: { path: sampleFile, days: 0, kind: "idle_expiry" }
        }
      });
      const breaksResult = breaksResp?.result as {
        content: Array<{ type: string; text: string }>;
      };
      const parsed = JSON.parse(breaksResult.content[0]!.text);
      expect(parsed.totalMatchingIncidents).toBe(1);
      expect(parsed.incidents[0].kind).toBe("idle_expiry");
    } finally {
      fs.rmSync(path.dirname(sampleFile), { recursive: true, force: true });
    }
  });

  test("scan_text_secrets masks secrets and returns redacted text", () => {
    const fakeKey = "sk_live_" + "1234567890abcdef123456";
    const resp = handleMcpRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "scan_text_secrets",
        arguments: { text: `Authorization: Bearer ${fakeKey}` }
      }
    });
    const result = resp?.result as { content: Array<{ type: string; text: string }> };
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.foundCount).toBe(1);
    expect(parsed.findings[0].category).toBe("STRIPE");
    expect(parsed.redactedText).not.toContain(fakeKey);
    expect(parsed.redactedText).toContain("__SHUNT_SECRET_STRIPE_01__");
  });

  test("check_mcp_schema_drift detects pure tool reordering", () => {
    const prev = JSON.stringify([
      { name: "read_file", input_schema: { type: "object" } },
      { name: "run_tests", input_schema: { type: "object" } }
    ]);
    const curr = JSON.stringify([
      { name: "run_tests", input_schema: { type: "object" } },
      { name: "read_file", input_schema: { type: "object" } }
    ]);
    const resp = handleMcpRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "check_mcp_schema_drift",
        arguments: { previousToolsJson: prev, currentToolsJson: curr }
      }
    });
    const result = resp?.result as { content: Array<{ type: string; text: string }> };
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.drifted).toBe(true);
    expect(parsed.drift.reordered).toBe(true);
    expect(parsed.drift.addedTools).toEqual([]);
  });

  test("scrub_coding_sessions supports non destructive dry run and outputDir copy mode", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-mcp-scrub-"));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-mcp-scrub-out-"));
    const filePath = path.join(tmpDir, "session.jsonl");
    const fakeKey = ["sk", "live", "mcpscrub1234567890abcdef"].join("_");
    const originalContent =
      JSON.stringify({ type: "user", text: `Leaked key=${fakeKey}` }) + "\n";
    fs.writeFileSync(filePath, originalContent, "utf8");

    try {
      const dryResp = handleMcpRequest({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "scrub_coding_sessions",
          arguments: { path: filePath }
        }
      });
      const dryResult = dryResp?.result as {
        content: Array<{ type: string; text: string }>;
      };
      expect(dryResult.content.length).toBe(2);
      const dryJson = JSON.parse(dryResult.content[1]!.text);
      expect(dryJson.mode).toBe("dry-run");
      expect(dryJson.totalRedactions).toBe(1);
      expect(dryJson.filesWritten).toBe(0);
      expect(fs.readFileSync(filePath, "utf8")).toBe(originalContent);

      const copyResp = handleMcpRequest({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "scrub_coding_sessions",
          arguments: { path: filePath, outputDir: outDir }
        }
      });
      const copyResult = copyResp?.result as {
        content: Array<{ type: string; text: string }>;
      };
      const copyJson = JSON.parse(copyResult.content[1]!.text);
      expect(copyJson.mode).toBe("copy");
      expect(copyJson.filesWritten).toBe(1);
      expect(fs.readFileSync(filePath, "utf8")).toBe(originalContent);
      const scrubbed = fs.readFileSync(path.join(outDir, "session.jsonl"), "utf8");
      expect(scrubbed).not.toContain(fakeKey);
      expect(scrubbed).toContain("__SHUNT_SECRET_STRIPE_01__");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("returns JSON-RPC error codes for unknown methods and invalid params", () => {
    const badMethod = handleMcpRequest({
      jsonrpc: "2.0",
      id: 7,
      method: "resources/unknown"
    });
    expect(badMethod?.error?.code).toBe(-32601);

    const badTool = handleMcpRequest({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "nonexistent_tool", arguments: {} }
    });
    expect(badTool?.error?.code).toBe(-32602);
  });
});

describe("AgentShunt MCP stdio child process integration", () => {
  test("node dist/cli.js mcp handles newline-delimited JSON and Content-Length framing", async () => {
    const cliPath = path.resolve(import.meta.dir, "..", "dist", "cli.js");
    expect(fs.existsSync(cliPath)).toBe(true);

    const child = spawn(process.execPath, [cliPath, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"]
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => stdoutChunks.push(d));
    child.stderr.on("data", (d: string) => stderrChunks.push(d));

    const initMsg = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    });
    const listMsg = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list"
    });
    const framedPing = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "ping"
    });

    child.stdin.write(initMsg + "\n");
    child.stdin.write(listMsg + "\n");
    child.stdin.write(
      `Content-Length: ${Buffer.byteLength(framedPing, "utf8")}\r\n\r\n${framedPing}`
    );
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });

    expect(exitCode).toBe(0);
    expect(stderrChunks.join("")).toBe("");

    const rawOut = stdoutChunks.join("");
    expect(rawOut).toContain(`"version":"${AGENTSHUNT_VERSION}"`);
    expect(rawOut).toContain("audit_coding_sessions");
    expect(rawOut).toContain("Content-Length:");
    expect(rawOut).toContain('"id":3');
  });
});
