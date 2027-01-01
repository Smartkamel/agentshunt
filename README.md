# AgentShunt

[![npm version](https://img.shields.io/npm/v/agentshunt.svg)](https://www.npmjs.com/package/agentshunt)
[![CI](https://github.com/Smartkamel/agentshunt/actions/workflows/ci.yml/badge.svg)](https://github.com/Smartkamel/agentshunt/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![AgentShunt MCP server](https://glama.ai/mcp/servers/Smartkamel/agentshunt/badges/score.svg)](https://glama.ai/mcp/servers/Smartkamel/agentshunt)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-smartkamel-agentshunt-0a0573dd/badge.svg)](https://www.tensorblock.co/mcp/servers/github-smartkamel-agentshunt-0a0573dd)
[![AgentShunt MCP on mcprush](https://mcprush.com/badge/agentshunt-mcp/score.svg)](https://mcprush.com/to/agentshunt-mcp?ref=badge)

Local Chrome DevTools and runtime firewall for AI coding agents.

One command, zero cloud, zero Docker, zero production runtime dependencies. AgentShunt sits on localhost between your coding agent and upstream model APIs so you can watch live turns stream in, pinpoint the exact line that broke prompt caching, scrub `.env` secrets in both directions, and stop runaway loops before they drain your budget.

![AgentShunt DevTools animated walkthrough showing live turns, prompt cache break diff, two way secret vault, and loop blocker](https://raw.githubusercontent.com/Smartkamel/agentshunt/main/docs/agentshunt-demo.gif)

## Audit past sessions in 2 seconds (no proxy needed)

Scan your existing local Claude Code (`~/.claude/projects/`), Codex (`~/.codex/sessions/`), or AgentShunt JSONL transcripts offline to see how much you spent, how much prompt caching saved, which idle breaks or prefix mutations caused cold reloads, repeated tool loops, and masked secret exposures:

```bash
npx agentshunt audit
npx agentshunt report --no-open
npx agentshunt audit --html ./agentshunt-report.html --privacy
npx agentshunt audit --share
npx agentshunt audit --share-svg ./audit-card.svg
npx agentshunt audit ./path/to/session.jsonl --json
```

`agentshunt report` generates a self contained offline single file HTML dashboard with searchable sessions, sortable cost and cache hit columns, cache break filters, runaway tool loops, masked secret hits, and one click JSON export. Pass `--privacy` to anonymize session names and omit masked previews before sharing.

Browse live interactive tools directly in your browser: [Interactive HTML Audit Report Demo](https://smartkamel.github.io/agentshunt/) and [Prompt Cache Cost and Secret Triage Lab](https://smartkamel.github.io/agentshunt/benchmark.html).

Prefer zero install? Drop any `.jsonl` transcript into the 100% client side browser auditor on [Hugging Face Spaces](https://huggingface.co/spaces/smartkamel/agentshunt) (files stay inside your browser and never leave your machine).

### Scrub leaked secrets and triage JWT expiry from existing transcripts

Clean historical API keys, JWTs, database URLs, and private keys out of local JSONL transcripts offline. Running `agentshunt scrub` defaults to a dry run preview that reports raw hits alongside distinct credential counts, decodes JWT `exp` claims locally via base64url to distinguish expired tokens (`ROTATE LOW`) from active credentials (`ROTATE HIGH`), and prints per file hit counts without touching disk:

```bash
# 1. Preview dominant categories, distinct credentials, and rotation priority (modifies nothing)
npx agentshunt scrub

# 2. Write sanitized copies and scrub-manifest.json to a separate folder
npx agentshunt scrub --output-dir ./scrubbed-logs

# 3. Or rewrite only dirty transcripts in place after saving .agentshunt.bak backups
npx agentshunt scrub --write
```

Every rewritten JSON line is parsed, scrubbed recursively across string values, serialized back to JSON, and verified with `JSON.parse` before an atomic rename. In `--output-dir` mode, original transcripts stay untouched and `scrub-manifest.json` stamps both `scrubberVersion` and a 12 character SHA256 `rulesDigest` onto every file entry as well as the manifest root alongside SHA256 before and after digests so merged manifests remain traceable per file. Pass `--env` to also redact sensitive values loaded from local `.env` files.

### Measure MCP server token tax and ordering stability

Audit every local stdio MCP server configured in `.mcp.json`, `~/.claude.json`, `.cursor/mcp.json`, or `claude_desktop_config.json`, or probe any standalone server directly before adding it to your coding agent:

```bash
# Audit all configured local stdio MCP servers
npx agentshunt mcp-audit

# Or probe a single server directly across 2 spawns for ordering stability
npx agentshunt mcp-audit --server memory -- npx -y @modelcontextprotocol/server-memory
```

`agentshunt mcp-audit` runs `initialize` plus `tools/list`, breaks down per turn token weight across `inputSchema`, `outputSchema`, `description`, and `instructions`, calculates 20 turn prompt cache overhead for Claude Opus and Sonnet (warm cached vs broken order), and flags servers whose tool ordering changes across restarts.

### Local Git pre push guard and GitHub Action

Install a lightweight zero dependency Git hook to block accidental commits or pushes of `.agentshunt.bak` backups or leaked credentials:

```bash
npx agentshunt hook install
npx agentshunt hook run
npx agentshunt hook uninstall
```

Or run the official composite GitHub Action in CI to audit repository transcripts automatically:

```yaml
- uses: Smartkamel/agentshunt@v0.7.0
  with:
    path: "."
    fail-on-secrets: "true"
```

AgentShunt also ships a built in agent skill at [`skills/agentshunt/SKILL.md`](skills/agentshunt/SKILL.md) compatible with Claude Code and standard skill installers.

## Try the live proxy demo in 5 seconds (no API key needed)

```bash
npx agentshunt demo
```

This starts the local proxy on `http://127.0.0.1:4040`, opens the DevTools workbench, and streams a realistic 7 turn coding agent session through localhost:

1. Turn 1 establishes the prompt cache prefix.
2. Turn 2 reuses the cached prefix at 91% hit rate.
3. Turn 3 leaks a Stripe key, AWS key, and database URL inside a tool output. AgentShunt scrubs all three outbound and restores the placeholder seamlessly inside the split SSE response stream.
4. Turn 4 injects a dynamic timestamp into `system[0]` and attaches a bloated lockfile. The Prompt Cache Breakpoint Analyzer pinpoints the exact diff line that invalidated the cache and flags the largest context growth contributor.
5. Turns 5 to 7 repeat the exact same failing `run_tests` call. On Turn 7, the circuit breaker trips with `HTTP 429` before the request leaves your machine.

## Usage

### Wrap a CLI coding agent directly

```bash
# Wrap Claude Code, Codex CLI, Gemini CLI, or any script
npx agentshunt -- claude
npx agentshunt -- codex
npx agentshunt -- gemini
npx agentshunt --budget 2.50 --loop-max 3 -- python agent.py
```

Or install globally once:

```bash
npm install -g agentshunt
agentshunt -- claude
```

AgentShunt starts the proxy, opens the DevTools workbench, injects `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, and `GEMINI_BASE_URL` into the child process, and prints a spend and savings summary when the command exits.

### Run as a standalone local proxy

```bash
npx agentshunt start --port 4040 --budget 5.00
```

Then point any compatible CLI or SDK at localhost:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:4040/anthropic"
export OPENAI_BASE_URL="http://127.0.0.1:4040/openai/v1"
export GEMINI_BASE_URL="http://127.0.0.1:4040/gemini"
```

Root provider paths (`/v1/messages`, `/v1/chat/completions`, `/v1/responses`, `/v1beta/models/...`) are also routed automatically without a prefix.

## Use as an MCP Server

AgentShunt ships with a zero dependency local stdio MCP server so Claude Code, Cursor, Windsurf, or any MCP client can audit coding sessions, inspect prompt cache breaks, scan snippets for secrets, and check tool schema drift directly inside a conversation.

Add it to Claude Code in one command:

```bash
claude mcp add agentshunt -- npx -y agentshunt mcp
```

Or add it to `.mcp.json` or `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "agentshunt": {
      "command": "npx",
      "args": ["-y", "agentshunt", "mcp"]
    }
  }
}
```

Exposed MCP tools:

* `audit_coding_sessions`: Audit local Claude Code, Codex, or AgentShunt JSONL transcripts offline for spend, cache savings, loops, and masked secret hits.
* `list_cache_breaks`: List idle TTL expiries and mid session prefix breaks sorted by estimated wasted USD.
* `scan_text_secrets`: Scan text for API keys, tokens, database URLs, JWTs, or private keys and return masked findings plus a redacted copy.
* `check_mcp_schema_drift`: Diff two serialized tool definition arrays to spot pure tool reordering or schema edits that break prompt caching.
* `scrub_coding_sessions`: Preview or copy scrub leaked secrets from local JSONL transcripts into a separate output directory with a verifiable `scrub-manifest.json` report.
* `audit_mcp_servers`: Measure per turn tool schema token tax, `outputSchema` share, 20 turn prompt cache overhead, and `tools/list` ordering stability across local stdio MCP servers.

You can also inspect [AgentShunt on Glama](https://glama.ai/mcp/servers/Smartkamel/agentshunt) to browse the exposed tool schemas, view its quality score, or test the server online with the [Glama MCP Inspector](https://glama.ai/mcp/inspector).

## What AgentShunt does

### Prompt Cache Breakpoint Analyzer and MCP Tool Schema Drift

Every turn is broken into five context buckets (`system`, `tools`, `history`, `tool_results`, `user`) and compared against the previous turn in exact wire order. When an earlier segment mutates (such as a dynamic clock injected into a system prompt) or an MCP server reorders, adds, removes, or edits tool definitions between turns, AgentShunt pinpoints the exact segment, structured tool drift (`reordered`, `added`, `removed`, `modified`), unified diff lines, and estimated dollar penalty. It also flags the single largest token growth contributor per turn.

### Two Way Reversible Secret Vault

On startup, AgentShunt loads sensitive entries from `.env`, `.env.local`, and `.env.development` in the working directory (disable with `--no-env`) and enables ten built in pattern scanners (Anthropic keys, OpenAI keys, Stripe keys, AWS access keys, GitHub tokens, Slack tokens, Google API keys, JWTs, database URLs with credentials, and PEM private keys).

* **Outbound:** Matched secrets are replaced with deterministic session placeholders like `__SHUNT_SECRET_STRIPE_01__` before leaving localhost.
* **Inbound:** A boundary aware SSE stream unredactor restores placeholders back to the real local value as tokens stream in, even when a placeholder is split across multiple consecutive SSE delta chunks. Local tools keep working while upstream logs never see the secret.

### Runtime Firewall and Live Breakpoints

* **Budget Cap:** Hard session spend cap set via `--budget` or edited live in the top bar. Returns a provider formatted `HTTP 402` error once reached.
* **Loop Circuit Breaker:** Detects both consecutive identical retries (same request hash or identical tool call arguments repeated `--loop-max` times) and oscillating `A -> B -> A -> B` cycles, tripping `HTTP 429` locally.
* **Break Next Turn:** Arm a live breakpoint in the UI to hold the next outgoing request before it hits the upstream API, inspect the scrubbed payload, and either forward or block it manually.
* **Kill Switch:** Immediately blocks all outgoing agent traffic with one click.

### Local Trace Persistence and Zero Cost Replay

Sanitized session traces are stored locally in `~/.agentshunt/sessions/*.jsonl`. Toggle **Replay** in the top bar (or pass `--replay`) to serve recorded SSE and JSON responses locally in milliseconds at `$0.00` cost while debugging agent code.

## Compatibility

| Client / SDK | Works transparently | Notes |
| --- | --- | --- |
| Claude Code (`claude`) | Yes | Supported via `ANTHROPIC_BASE_URL` |
| OpenAI Codex CLI (`codex`) | Yes | Supported via `OPENAI_BASE_URL` |
| Gemini CLI (`gemini`) | Yes | Supported via `GEMINI_BASE_URL` |
| Anthropic / OpenAI / Gemini SDKs | Yes | Python, TypeScript, Go, Rust via base URL |
| OpenRouter / Ollama / DeepSeek | Yes | Pass `--openai-upstream <url>` |
| Hosted IDE backends (e.g. Cursor) | Partial | Only works when configured with a custom OpenAI/Anthropic base URL |

## CLI Reference

```text
agentshunt start [options]          Start standalone proxy and open DevTools UI
agentshunt demo [options]           Start proxy and stream a 7 turn live demo
agentshunt audit [path] [options]   Audit local Claude Code / Codex / AgentShunt JSONL logs
agentshunt report [path] [options]  Generate an interactive single file HTML audit report
agentshunt scrub [path] [options]   Scrub leaked secrets from local JSONL transcripts (dry run default)
agentshunt hook <install|run|uninstall>  Install or run local Git pre push secret and backup guard
agentshunt mcp-audit [options] [-- cmd]  Measure MCP server tool schema token tax and order stability
agentshunt mcp                      Start local stdio MCP server for coding agents
agentshunt [options] -- <cmd...>    Wrap an agent command with transparent proxy env

Options:
  -p, --port <number>               Proxy and DevTools port (default: 4040)
  --host <addr>                     Bind host (default: 127.0.0.1)
  -b, --budget <usd>                Hard session budget cap in USD
  --loop-max <count>                Repeated calls before tripping breaker (default: 3)
  --replay                          Serve recorded responses locally at $0.00 cost
  --days <count>                    For audit: scan logs modified in last N days (default: 14)
  --top <count>                     For audit: max incidents to print (default: 5)
  --share                           For audit: print a privacy safe shareable stats card
  --share-svg <file>                For audit: save a 1200x630 dark mode SVG stats card
  --html, -o, --output <file>       For audit/report: save interactive single file HTML report
  --output-dir, -o <dir>            For scrub: write sanitized copies and manifest without touching originals
  --write                           For scrub: rewrite dirty transcripts in place with .agentshunt.bak backups
  --dirty-only                      For scrub with --output-dir: copy only files that contained secrets
  --no-backup                       For scrub with --write: skip creating .agentshunt.bak backups
  --env                             For scrub: also redact sensitive values from local .env files
  --manifest <file>                 For scrub: write verifiable JSON redaction manifest to a file
  --privacy                         For report/scrub: omit session names and secret previews
  --json                            For audit/scrub: print machine readable JSON report
  --no-env                          Skip automatic .env secret loading
  --no-open                         Do not auto open the browser
  --anthropic-upstream <url>        Custom Anthropic upstream URL
  --openai-upstream <url>           Custom OpenAI compatible upstream URL
  --gemini-upstream <url>           Custom Gemini upstream URL
```

## Development

Requires Node.js 20+ (or Bun 1.x). The proxy runtime uses only Node built in modules (`node:http`, `node:https`, `node:crypto`, `node:fs`, `node:child_process`).

```bash
bun install
bun run typecheck
bun run build
bun test
```

## License

MIT
