#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditLogs,
  formatAuditReportTerminal,
  formatAuditShareCard,
  renderAuditReportHtml,
  renderAuditShareSvg
} from "./audit.js";
import { runDemoScenario } from "./demo.js";
import {
  formatHookResultTerminal,
  installGitHook,
  runGitHookCheck,
  uninstallGitHook,
  type HookStage
} from "./hook.js";
import {
  AGENTSHUNT_VERSION,
  startMcpStdioServer
} from "./mcp.js";
import {
  auditMcpServers,
  formatMcpAuditTerminal,
  type McpServerSpec
} from "./mcp-audit.js";
import { AgentShuntServer } from "./proxy.js";
import { formatScrubReportTerminal, scrubLogs } from "./scrub.js";

interface CliArgs {
  mode: "start" | "demo" | "wrap" | "audit" | "report" | "scrub" | "hook" | "mcp-audit" | "mcp" | "help" | "version";
  port: number;
  host: string;
  budget: number | null;
  loopMax: number;
  loadEnv: boolean;
  openBrowser: boolean;
  replay: boolean;
  auditPath?: string;
  auditDays: number;
  daysExplicit: boolean;
  auditTop: number;
  share: boolean;
  shareSvgPath?: string;
  htmlPath?: string;
  scrubPath?: string;
  scrubDays: number;
  scrubWrite: boolean;
  outputDir?: string;
  dirtyOnly: boolean;
  noBackup: boolean;
  scrubEnv: boolean;
  manifestPath?: string;
  privacySafe: boolean;
  hookAction: "install" | "uninstall" | "run";
  hookStage: HookStage;
  hookDir?: string;
  mcpConfigPath?: string;
  mcpServerName?: string;
  mcpRuns: number;
  mcpTimeoutMs: number;
  mcpServerCommand: string[];
  json: boolean;
  anthropicUpstream?: string;
  openaiUpstream?: string;
  geminiUpstream?: string;
  wrapCommand: string[];
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    mode: "start",
    port: 4040,
    host: "127.0.0.1",
    budget: null,
    loopMax: 3,
    loadEnv: true,
    openBrowser: true,
    replay: false,
    auditDays: 14,
    daysExplicit: false,
    auditTop: 5,
    share: false,
    scrubDays: 0,
    scrubWrite: false,
    dirtyOnly: false,
    noBackup: false,
    scrubEnv: false,
    privacySafe: false,
    hookAction: "install",
    hookStage: "pre-push",
    mcpRuns: 2,
    mcpTimeoutMs: 25_000,
    mcpServerCommand: [],
    json: false,
    wrapCommand: []
  };

  let i = 0;
  let positionalStarted = false;

  while (i < argv.length) {
    const arg = argv[i]!;

    if (arg === "--") {
      result.mode = "wrap";
      result.wrapCommand = argv.slice(i + 1);
      break;
    }

    if (!positionalStarted && (arg === "-h" || arg === "--help")) {
      result.mode = "help";
      return result;
    }
    if (!positionalStarted && (arg === "-v" || arg === "--version")) {
      result.mode = "version";
      return result;
    }

    if (!positionalStarted && arg.startsWith("-")) {
      if ((arg === "-p" || arg === "--port") && argv[i + 1]) {
        const parsed = Number(argv[i + 1]);
        if (Number.isFinite(parsed) && parsed >= 0) result.port = parsed;
        i += 2;
        continue;
      }
      if (arg === "--host" && argv[i + 1]) {
        result.host = argv[i + 1]!;
        i += 2;
        continue;
      }
      if ((arg === "-b" || arg === "--budget") && argv[i + 1]) {
        const parsed = Number(argv[i + 1]);
        if (Number.isFinite(parsed) && parsed >= 0) result.budget = parsed;
        i += 2;
        continue;
      }
      if (arg === "--loop-max" && argv[i + 1]) {
        const parsed = Number(argv[i + 1]);
        if (Number.isFinite(parsed) && parsed >= 2) result.loopMax = parsed;
        i += 2;
        continue;
      }
      if (arg === "--no-env") {
        result.loadEnv = false;
        i += 1;
        continue;
      }
      if (arg === "--no-open") {
        result.openBrowser = false;
        i += 1;
        continue;
      }
      if (arg === "--replay") {
        result.replay = true;
        i += 1;
        continue;
      }
      if (arg === "--json") {
        result.json = true;
        i += 1;
        continue;
      }
      if (arg === "--days" && argv[i + 1]) {
        const parsed = Number(argv[i + 1]);
        if (Number.isFinite(parsed) && parsed >= 0) {
          result.auditDays = parsed;
          result.scrubDays = parsed;
          result.daysExplicit = true;
        }
        i += 2;
        continue;
      }
      if (arg === "--top" && argv[i + 1]) {
        const parsed = Number(argv[i + 1]);
        if (Number.isFinite(parsed) && parsed >= 1) result.auditTop = parsed;
        i += 2;
        continue;
      }
      if (arg === "--anthropic-upstream" && argv[i + 1]) {
        result.anthropicUpstream = argv[i + 1];
        i += 2;
        continue;
      }
      if (arg === "--openai-upstream" && argv[i + 1]) {
        result.openaiUpstream = argv[i + 1];
        i += 2;
        continue;
      }
      if (arg === "--gemini-upstream" && argv[i + 1]) {
        result.geminiUpstream = argv[i + 1];
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (!positionalStarted) {
      if (arg === "start") {
        result.mode = "start";
        i += 1;
        continue;
      }
      if (arg === "demo") {
        result.mode = "demo";
        i += 1;
        continue;
      }
      if (arg === "mcp-audit") {
        result.mode = "mcp-audit";
        i += 1;
        while (i < argv.length) {
          const next = argv[i]!;
          if (next === "--") {
            result.mcpServerCommand = argv.slice(i + 1);
            break;
          } else if (next === "--json") {
            result.json = true;
            i += 1;
          } else if ((next === "--config" || next === "-c") && argv[i + 1]) {
            result.mcpConfigPath = argv[i + 1];
            i += 2;
          } else if ((next === "--server" || next === "--name") && argv[i + 1]) {
            result.mcpServerName = argv[i + 1];
            i += 2;
          } else if (next === "--runs" && argv[i + 1]) {
            const parsed = Number(argv[i + 1]);
            if (Number.isFinite(parsed) && parsed >= 1) result.mcpRuns = Math.floor(parsed);
            i += 2;
          } else if ((next === "--timeout" || next === "--timeout-ms") && argv[i + 1]) {
            const parsed = Number(argv[i + 1]);
            if (Number.isFinite(parsed) && parsed >= 1000) result.mcpTimeoutMs = Math.floor(parsed);
            i += 2;
          } else if (!next.startsWith("-") && !result.mcpConfigPath) {
            result.mcpConfigPath = next;
            i += 1;
          } else {
            i += 1;
          }
        }
        return result;
      }
      if (arg === "mcp") {
        result.mode = "mcp";
        return result;
      }
      if (arg === "audit" || arg === "report") {
        result.mode = arg;
        i += 1;
        while (i < argv.length) {
          const next = argv[i]!;
          if (next === "--json") {
            result.json = true;
            i += 1;
          } else if (next === "--share") {
            result.share = true;
            i += 1;
          } else if (next === "--privacy") {
            result.privacySafe = true;
            i += 1;
          } else if (next === "--no-open") {
            result.openBrowser = false;
            i += 1;
          } else if (next === "--share-svg" && argv[i + 1]) {
            result.shareSvgPath = argv[i + 1];
            i += 2;
          } else if ((next === "--html" || next === "-o" || next === "--output") && argv[i + 1]) {
            result.htmlPath = argv[i + 1];
            i += 2;
          } else if (next === "--days" && argv[i + 1]) {
            const parsed = Number(argv[i + 1]);
            if (Number.isFinite(parsed) && parsed >= 0) result.auditDays = parsed;
            i += 2;
          } else if (next === "--top" && argv[i + 1]) {
            const parsed = Number(argv[i + 1]);
            if (Number.isFinite(parsed) && parsed >= 1) result.auditTop = parsed;
            i += 2;
          } else if (!next.startsWith("-") && !result.auditPath) {
            result.auditPath = next;
            i += 1;
          } else {
            i += 1;
          }
        }
        return result;
      }
      if (arg === "scrub") {
        result.mode = "scrub";
        i += 1;
        while (i < argv.length) {
          const next = argv[i]!;
          if (next === "--json") {
            result.json = true;
            i += 1;
          } else if (next === "--write") {
            result.scrubWrite = true;
            i += 1;
          } else if (next === "--dirty-only") {
            result.dirtyOnly = true;
            i += 1;
          } else if (next === "--no-backup") {
            result.noBackup = true;
            i += 1;
          } else if (next === "--env") {
            result.scrubEnv = true;
            i += 1;
          } else if (next === "--privacy") {
            result.privacySafe = true;
            i += 1;
          } else if (
            (next === "--output-dir" || next === "--out-dir" || next === "-o") &&
            argv[i + 1]
          ) {
            result.outputDir = argv[i + 1];
            i += 2;
          } else if (next === "--manifest" && argv[i + 1]) {
            result.manifestPath = argv[i + 1];
            i += 2;
          } else if (next === "--days" && argv[i + 1]) {
            const parsed = Number(argv[i + 1]);
            if (Number.isFinite(parsed) && parsed >= 0) {
              result.scrubDays = parsed;
              result.daysExplicit = true;
            }
            i += 2;
          } else if (!next.startsWith("-") && !result.scrubPath) {
            result.scrubPath = next;
            i += 1;
          } else {
            i += 1;
          }
        }
        return result;
      }
      if (arg === "hook") {
        result.mode = "hook";
        i += 1;
        while (i < argv.length) {
          const next = argv[i]!;
          if (next === "install" || next === "uninstall" || next === "run") {
            result.hookAction = next;
            i += 1;
          } else if (next === "--pre-commit") {
            result.hookStage = "pre-commit";
            i += 1;
          } else if (next === "--pre-push") {
            result.hookStage = "pre-push";
            i += 1;
          } else if (next === "--stage" && argv[i + 1]) {
            const st = argv[i + 1];
            if (st === "pre-commit" || st === "pre-push") {
              result.hookStage = st;
            }
            i += 2;
          } else if (next === "--json") {
            result.json = true;
            i += 1;
          } else if (!next.startsWith("-") && !result.hookDir) {
            result.hookDir = next;
            i += 1;
          } else {
            i += 1;
          }
        }
        return result;
      }
      if (arg === "help") {
        result.mode = "help";
        return result;
      }
      positionalStarted = true;
      result.mode = "wrap";
      result.wrapCommand = argv.slice(i);
      break;
    }

    i += 1;
  }

  return result;
}

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function resolveWindowsExecutable(cmd: string): string {
  if (cmd.includes("\\") || cmd.includes("/") || path.extname(cmd)) {
    return cmd;
  }
  const pathEnv = process.env["PATH"] ?? "";
  const pathext = (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean);
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of pathext) {
      const candidate = path.join(dir, cmd + ext);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return cmd;
}

function spawnWrappedCommand(
  cmd: string,
  cmdArgs: string[],
  env: NodeJS.ProcessEnv
) {
  if (process.platform !== "win32") {
    return spawn(cmd, cmdArgs, { stdio: "inherit", env });
  }
  const resolved = resolveWindowsExecutable(cmd);
  const lower = resolved.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const comspec = process.env["ComSpec"] || "cmd.exe";
    const commandLine = [resolved, ...cmdArgs].map(quoteWindowsArg).join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      stdio: "inherit",
      env,
      windowsVerbatimArguments: true
    });
  }
  return spawn(resolved, cmdArgs, { stdio: "inherit", env });
}

function openUrlInBrowser(url: string): void {
  const platform = process.platform;
  try {
    if (platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore"
      }).unref();
    } else if (platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // Non-fatal on headless environments
  }
}

function printHelp(): void {
  const helpText = [
    "",
    `AgentShunt v${AGENTSHUNT_VERSION}  Local Chrome DevTools and runtime firewall for AI coding agents`,
    "",
    "Usage:",
    "  agentshunt start [options]          Start standalone proxy and open DevTools UI",
    "  agentshunt demo [options]           Start proxy and stream a 7-turn live demo",
    "  agentshunt audit [path] [options]   Audit local Claude Code / Codex / AgentShunt JSONL logs",
    "  agentshunt report [path] [options]  Generate an interactive single file HTML audit report",
    "  agentshunt scrub [path] [options]   Scrub leaked secrets from local JSONL transcripts (dry run default)",
    "  agentshunt hook <install|run|uninstall>  Install or run local Git pre push secret and backup guard",
    "  agentshunt mcp-audit [options] [-- cmd]  Measure MCP server tool schema token tax and order stability",
    "  agentshunt mcp                      Start local stdio MCP server for coding agents",
    "  agentshunt [options] -- <cmd...>    Wrap an agent command with transparent proxy env",
    "  agentshunt claude                   Shortcut wrapper for Claude Code / Codex / Gemini CLI",
    "",
    "Options:",
    "  -p, --port <number>                 Proxy & DevTools port (default: 4040)",
    "  --host <addr>                       Bind host (default: 127.0.0.1)",
    "  -b, --budget <usd>                  Hard session budget cap in USD (e.g. --budget 2.50)",
    "  --loop-max <count>                  Consecutive repeated calls before breaking (default: 3)",
    "  --replay                            Serve recorded responses locally at $0.00 cost",
    "  --days <count>                      For audit: scan logs modified in last N days (default: 14)",
    "  --top <count>                       For audit: max incidents to print (default: 5)",
    "  --share                             For audit: print a privacy safe shareable stats card",
    "  --share-svg <file>                  For audit: save a 1200x630 dark mode SVG stats card",
    "  --html, -o, --output <file>         For audit/report: save interactive single file HTML report",
    "  --output-dir, -o <dir>              For scrub: write sanitized copies and manifest without touching originals",
    "  --write                             For scrub: rewrite dirty transcripts in place with .agentshunt.bak backups",
    "  --dirty-only                        For scrub with --output-dir: only copy files that contained secrets",
    "  --no-backup                         For scrub with --write: skip creating .agentshunt.bak backups",
    "  --env                               For scrub: also redact sensitive values from local .env files",
    "  --manifest <file>                   For scrub: write verifiable JSON redaction manifest to a file",
    "  --privacy                           For report/scrub: omit session names and secret previews",
    "  --json                              For audit/scrub: print machine readable JSON report",
    "  --no-env                            Disable automatic .env secret vault loading",
    "  --no-open                           Do not auto-open the DevTools UI in browser",
    "  --anthropic-upstream <url>          Custom Anthropic upstream URL",
    "  --openai-upstream <url>             Custom OpenAI / OpenRouter / Ollama upstream URL",
    "  --gemini-upstream <url>             Custom Gemini upstream URL",
    "  -h, --help                          Show this help message",
    "  -v, --version                       Show version",
    ""
  ].join("\n");
  process.stdout.write(helpText);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.mode === "help") {
    printHelp();
    return;
  }
  if (args.mode === "version") {
    process.stdout.write(`${AGENTSHUNT_VERSION}\n`);
    return;
  }
  if (args.mode === "mcp") {
    startMcpStdioServer();
    return;
  }
  if (args.mode === "mcp-audit") {
    let explicitServers: McpServerSpec[] | undefined;
    if (args.mcpServerCommand.length > 0) {
      const cmd = args.mcpServerCommand[0]!;
      const cmdArgs = args.mcpServerCommand.slice(1);
      explicitServers = [
        {
          name: args.mcpServerName ?? cmd,
          command: cmd,
          args: cmdArgs,
          source: "cli"
        }
      ];
    }
    const report = await auditMcpServers({
      configPath: args.mcpConfigPath,
      servers: explicitServers,
      runs: args.mcpRuns,
      timeoutMs: args.mcpTimeoutMs
    });
    if (args.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatMcpAuditTerminal(report));
    }
    return;
  }
  if (args.mode === "hook") {
    if (args.hookAction === "install") {
      const installed = installGitHook({
        cwd: args.hookDir,
        stage: args.hookStage
      });
      if (args.json) {
        process.stdout.write(JSON.stringify(installed, null, 2) + "\n");
      } else {
        process.stdout.write(
          `\n  Installed AgentShunt Git guard (${installed.stage}) at ${installed.hookPath}\n  GitHub & updates: https://github.com/Smartkamel/agentshunt\n\n`
        );
      }
      return;
    }
    if (args.hookAction === "uninstall") {
      const removed = uninstallGitHook({
        cwd: args.hookDir,
        stage: args.hookStage
      });
      if (args.json) {
        process.stdout.write(JSON.stringify(removed, null, 2) + "\n");
      } else {
        process.stdout.write(
          removed.removed
            ? `\n  Removed AgentShunt Git guard from ${removed.hookPath}\n\n`
            : `\n  No AgentShunt Git guard block found at ${removed.hookPath}\n\n`
        );
      }
      return;
    }
    const check = runGitHookCheck({
      cwd: args.hookDir,
      stage: args.hookStage
    });
    if (args.json) {
      process.stdout.write(JSON.stringify(check, null, 2) + "\n");
    } else {
      const formatted = formatHookResultTerminal(check);
      if (check.ok) {
        process.stdout.write(formatted);
      } else {
        process.stderr.write(formatted);
      }
    }
    if (!check.ok) {
      process.exitCode = 1;
    }
    return;
  }
  if (args.mode === "scrub") {
    const report = scrubLogs(args.scrubPath, {
      days: args.scrubDays,
      write: args.scrubWrite,
      outputDir: args.outputDir,
      dirtyOnly: args.dirtyOnly,
      backup: !args.noBackup,
      loadEnv: args.scrubEnv,
      manifestPath: args.manifestPath,
      privacySafe: args.privacySafe
    });
    if (args.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(
        formatScrubReportTerminal(report, { targetHint: args.scrubPath })
      );
    }
    return;
  }
  if (args.mode === "audit" || args.mode === "report") {
    const report = auditLogs(args.auditPath, { days: args.auditDays });
    if (args.shareSvgPath) {
      const targetSvg = path.resolve(args.shareSvgPath);
      fs.mkdirSync(path.dirname(targetSvg), { recursive: true });
      fs.writeFileSync(targetSvg, renderAuditShareSvg(report), "utf8");
      if (!args.json) {
        process.stdout.write(`  Saved privacy safe SVG card to ${targetSvg}\n`);
      }
    }
    const htmlOutPath =
      args.htmlPath ?? (args.mode === "report" ? "agentshunt-report.html" : undefined);
    if (htmlOutPath) {
      const targetHtml = path.resolve(htmlOutPath);
      fs.mkdirSync(path.dirname(targetHtml), { recursive: true });
      fs.writeFileSync(
        targetHtml,
        renderAuditReportHtml(report, { privacySafe: args.privacySafe }),
        "utf8"
      );
      if (!args.json) {
        process.stdout.write(`  Saved interactive HTML report to ${targetHtml}\n`);
      }
      if (args.mode === "report" && args.openBrowser) {
        openUrlInBrowser(targetHtml);
      }
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else if (args.share) {
      process.stdout.write(formatAuditShareCard(report));
    } else if (args.mode === "audit") {
      process.stdout.write(formatAuditReportTerminal(report, { top: args.auditTop }));
    }
    return;
  }

  const server = new AgentShuntServer({
    port: args.port,
    host: args.host,
    loadEnv: args.loadEnv,
    upstreams: {
      anthropic: args.anthropicUpstream,
      openai: args.openaiUpstream,
      gemini: args.geminiUpstream
    },
    firewall: {
      budgetCapUsd: args.budget,
      loopMaxRepeats: args.loopMax,
      replayMode: args.replay
    },
    sessionLabel:
      args.mode === "demo"
        ? "Demo: Payments Webhook Fix"
        : args.mode === "wrap" && args.wrapCommand[0]
          ? `Wrapped: ${args.wrapCommand[0]}`
          : "Live Session",
    onDemoTrigger: async (proxyBaseUrl) => {
      await runDemoScenario(proxyBaseUrl);
    }
  });

  const info = await server.start();
  const armedCount = server.vault.getArmedSecrets().length;

  process.stdout.write(
    [
      "",
      `  AgentShunt listening on ${info.baseUrl}`,
      `  DevTools UI:  ${info.uiUrl}`,
      `  Secret Vault: ${armedCount} .env secrets armed + 10 pattern detectors`,
      args.budget !== null ? `  Budget Cap:   $${args.budget.toFixed(2)}` : `  Budget Cap:   unlimited (editable live in UI)`,
      ""
    ].join("\n")
  );

  if (args.openBrowser) {
    openUrlInBrowser(info.uiUrl);
  }

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });

  if (args.mode === "demo") {
    process.stdout.write("  Streaming live 7-turn agent simulation into DevTools...\n\n");
    const summary = await runDemoScenario(info.baseUrl);
    process.stdout.write(
      `  Demo finished (${summary.turnsSent} turns captured, ${summary.blockedTurns} blocked by loop breaker).\n` +
        `  Inspect the trace at ${info.uiUrl} or press Ctrl+C to exit.\n`
    );
    return;
  }

  if (args.mode === "wrap") {
    const [cmd, ...cmdArgs] = args.wrapCommand;
    if (!cmd) {
      printHelp();
      await server.stop();
      process.exit(1);
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ANTHROPIC_BASE_URL: `${info.baseUrl}/anthropic`,
      OPENAI_BASE_URL: `${info.baseUrl}/openai/v1`,
      OPENAI_API_BASE: `${info.baseUrl}/openai/v1`,
      GEMINI_BASE_URL: `${info.baseUrl}/gemini`,
      GOOGLE_GEMINI_BASE_URL: `${info.baseUrl}/gemini`
    };

    process.stdout.write(`  Launching wrapped command: ${cmd} ${cmdArgs.join(" ")}\n\n`);
    const child = spawnWrappedCommand(cmd, cmdArgs, childEnv);

    child.on("exit", async (code) => {
      const totals = server.store.computeActiveTotals();
      process.stdout.write(
        [
          "",
          `  Session summary: ${totals.turnCount} turns | $${totals.totalUsd.toFixed(4)} spent | $${totals.savedByCacheUsd.toFixed(4)} saved by cache | ${totals.totalRedactions} secrets redacted | ${totals.blockedCount} blocked`,
          ""
        ].join("\n")
      );
      await server.stop();
      process.exit(code ?? 0);
    });
    return;
  }

  // Standalone start mode: print copy-ready environment exports
  process.stdout.write(
    [
      "  Point any CLI agent or SDK to AgentShunt:",
      `    export ANTHROPIC_BASE_URL="${info.baseUrl}/anthropic"`,
      `    export OPENAI_BASE_URL="${info.baseUrl}/openai/v1"`,
      `    export GEMINI_BASE_URL="${info.baseUrl}/gemini"`,
      "",
      "  Press Ctrl+C to stop.",
      ""
    ].join("\n")
  );
}

main().catch((err) => {
  process.stderr.write(`AgentShunt error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
