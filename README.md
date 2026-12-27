# AgentShunt

[![CI](https://github.com/Smartkamel/agentshunt/actions/workflows/ci.yml/badge.svg)](https://github.com/Smartkamel/agentshunt/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Local Chrome DevTools and runtime firewall for AI coding agents.

One command, zero cloud, zero Docker, zero production runtime dependencies. AgentShunt sits on localhost between your coding agent and upstream model APIs so you can watch live turns stream in, pinpoint the exact line that broke prompt caching, scrub `.env` secrets in both directions, and stop runaway loops before they drain your budget.

![AgentShunt DevTools showing live turn waterfall, prompt cache break diagnosis, and context composition](docs/devtools-preview.png)

## Quick Start

### Install globally from the latest release (Node 20+, zero runtime dependencies)

```bash
npm install -g https://github.com/Smartkamel/agentshunt/releases/download/v0.1.0/agentshunt-0.1.0.tgz
agentshunt demo
```

Or run the live demo immediately without installing globally:

```bash
npx -y https://github.com/Smartkamel/agentshunt/releases/download/v0.1.0/agentshunt-0.1.0.tgz demo
```

Or run from source:

```bash
git clone https://github.com/Smartkamel/agentshunt.git
cd agentshunt
npm install
npm run build
node dist/cli.js demo
```

Running `agentshunt demo` starts the local proxy on `http://127.0.0.1:4040`, opens the DevTools workbench, and streams a realistic 7 turn coding agent session through localhost with no API key needed:

1. Turn 1 establishes the prompt cache prefix.
2. Turn 2 reuses the cached prefix at 91% hit rate.
3. Turn 3 leaks a Stripe key, AWS key, and database URL inside a tool output. AgentShunt scrubs all three outbound and restores the placeholder seamlessly inside the split SSE response stream.
4. Turn 4 injects a dynamic timestamp into `system[0]` and attaches a bloated lockfile. The Prompt Cache Breakpoint Analyzer pinpoints the exact diff line that invalidated the cache and flags the largest context growth contributor.
5. Turns 5 to 7 repeat the exact same failing `run_tests` call. On Turn 7, the circuit breaker trips with `HTTP 429` before the request leaves your machine.

## Usage

### Wrap a CLI coding agent directly

```bash
# Wrap Claude Code, Codex CLI, Gemini CLI, or any script
agentshunt -- claude
agentshunt -- codex
agentshunt -- gemini
agentshunt --budget 2.50 --loop-max 3 -- python agent.py
```

AgentShunt starts the proxy, opens the DevTools workbench, injects `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, and `GEMINI_BASE_URL` into the child process, and prints a spend and savings summary when the command exits.

### Run as a standalone local proxy

```bash
agentshunt start --port 4040 --budget 5.00
```

Then point any compatible CLI or SDK at localhost:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:4040/anthropic"
export OPENAI_BASE_URL="http://127.0.0.1:4040/openai/v1"
export GEMINI_BASE_URL="http://127.0.0.1:4040/gemini"
```

Root provider paths (`/v1/messages`, `/v1/chat/completions`, `/v1/responses`, `/v1beta/models/...`) are also routed automatically without a prefix.

## What AgentShunt does

### Prompt Cache Breakpoint Analyzer and Context Diff

Every turn is broken into five context buckets (`system`, `tools`, `history`, `tool_results`, `user`) and compared against the previous turn in exact wire order. When an earlier segment mutates (such as a dynamic clock injected into a system prompt or reordered tool schemas), AgentShunt highlights the exact segment and unified diff lines that broke prompt caching along with the estimated dollar penalty. It also flags the single largest token growth contributor per turn.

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

Sanitized session traces are stored locally in `.agentshunt/sessions/*.jsonl`. Toggle **Replay** in the top bar (or pass `--replay`) to serve recorded SSE and JSON responses locally in milliseconds at `$0.00` cost while debugging agent code.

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
agentshunt [options] -- <cmd...>    Wrap an agent command with transparent proxy env

Options:
  -p, --port <number>               Proxy and DevTools port (default: 4040)
  --host <addr>                     Bind host (default: 127.0.0.1)
  -b, --budget <usd>                Hard session budget cap in USD
  --loop-max <count>                Repeated calls before tripping breaker (default: 3)
  --replay                          Serve recorded responses locally at $0.00 cost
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
