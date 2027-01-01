import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditMcpServers,
  discoverMcpConfigServers,
  formatMcpAuditTerminal
} from "../src/mcp-audit.js";

describe("MCP Server Token Tax and Schema Stability Auditor (agentshunt mcp-audit)", () => {
  test("audits built in agentshunt mcp server across 2 runs with deterministic tool order", async () => {
    const cliPath = path.resolve(import.meta.dir, "..", "dist", "cli.js");
    expect(fs.existsSync(cliPath)).toBe(true);

    const report = await auditMcpServers({
      runs: 2,
      timeoutMs: 10_000,
      servers: [
        {
          name: "agentshunt",
          command: process.execPath,
          args: [cliPath, "mcp"],
          source: "test"
        }
      ]
    });

    expect(report.serversAudited).toBe(1);
    expect(report.serversSucceeded).toBe(1);
    expect(report.serversFailed).toBe(0);
    expect(report.unstableOrderCount).toBe(0);
    expect(report.totalTools).toBe(6);
    expect(report.totalTokensPerTurn).toBeGreaterThan(200);

    const srv = report.servers[0]!;
    expect(srv.status).toBe("ok");
    expect(srv.serverInfo?.name).toBe("agentshunt");
    expect(srv.runsCompleted).toBe(2);
    expect(srv.deterministicOrder).toBe(true);
    expect(srv.schemaStable).toBe(true);
    expect(srv.opus20TurnBrokenOrderUsd).toBeGreaterThan(srv.opus20TurnWarmUsd);

    const text = formatMcpAuditTerminal(report);
    expect(text).toContain("[ORDER OK]");
    expect(text).toContain("agentshunt");
    expect(text).toContain("https://github.com/Smartkamel/agentshunt");
  });

  test("detects non deterministic tools/list ordering across repeated spawns and measures outputSchema share", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-mcp-audit-"));
    const stateFile = path.join(tmpDir, "run-count.txt");
    const serverScript = path.join(tmpDir, "flaky-mcp.mjs");
    const configPath = path.join(tmpDir, ".mcp.json");

    fs.writeFileSync(
      serverScript,
      `
import fs from "node:fs";
const stateFile = process.argv[2];
const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, "utf8")) + 1 : 1;
fs.writeFileSync(stateFile, String(count), "utf8");
const tools = [
  {
    name: "alpha_search",
    description: "Search records across project workspaces.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, snippet: { type: "string" } } } } } }
  },
  {
    name: "zeta_export",
    description: "Export records to JSON.",
    inputSchema: { type: "object", properties: { format: { type: "string" } } }
  }
];
const ordered = count % 2 === 0 ? [...tools].reverse() : tools;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "flaky-test", version: "1.0.0" },
          instructions: "Use alpha_search before zeta_export."
        }
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: ordered }
      }) + "\\n");
    }
  }
});
`,
      "utf8"
    );

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          flaky: {
            command: process.execPath,
            args: [serverScript, stateFile]
          }
        }
      }),
      "utf8"
    );

    try {
      const discovered = discoverMcpConfigServers({ configPath });
      expect(discovered.length).toBe(1);
      expect(discovered[0]?.name).toBe("flaky");

      const report = await auditMcpServers({
        configPath,
        runs: 2,
        timeoutMs: 10_000
      });

      expect(report.serversAudited).toBe(1);
      expect(report.serversSucceeded).toBe(1);
      expect(report.unstableOrderCount).toBe(1);
      const srv = report.servers[0]!;
      expect(srv.deterministicOrder).toBe(false);
      expect(srv.schemaStable).toBe(true);
      expect(srv.outputSchemaTokens).toBeGreaterThan(0);
      expect(srv.outputSchemaSharePct).toBeGreaterThan(10);
      expect(srv.instructionsTokens).toBeGreaterThan(0);

      const terminal = formatMcpAuditTerminal(report);
      expect(terminal).toContain("[ORDER DRIFT]");
      expect(terminal).toContain("reordered across spawns");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
