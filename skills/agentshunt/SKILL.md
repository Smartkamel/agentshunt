---
name: agentshunt
description: Audit and scrub local Claude Code, Codex, and AgentShunt JSONL session transcripts offline for prompt cache breaks, MCP tool schema drift, repeated tool loops, leaked API keys, database URLs, and unexpired JWTs.
---

# AgentShunt Coding Agent Audit and Secret Guard

Use AgentShunt whenever you need to inspect local coding agent spend, pinpoint prompt cache invalidations, verify MCP tool schema ordering stability, triage leaked credentials in JSONL transcripts, or install a local Git pre push secret guard.

All offline audit, report, scrub, and hook commands run 100% locally with zero cloud uploads and zero production runtime dependencies.

## 1. Audit Local Sessions for Spend, Cache Breaks, and Loops

Run an offline audit across `~/.claude/projects/`, `~/.codex/sessions/`, and `~/.agentshunt/sessions/`:

```bash
npx agentshunt audit --days 14
```

Generate a single file interactive HTML dashboard or a privacy safe summary card without file paths or masked secret previews:

```bash
npx agentshunt report --no-open --privacy
npx agentshunt audit --share
```

## 2. Triage and Scrub Leaked Credentials Safely

Start with the default dry run preview. AgentShunt reports raw hits alongside distinct credential counts, decodes JWT `exp` claims offline via base64url to distinguish expired tokens (`ROTATE LOW`) from live credentials (`ROTATE HIGH`), and never modifies files on disk unless explicitly asked:

```bash
npx agentshunt scrub
```

Write sanitized copies plus a verifiable `scrub-manifest.json` (recording per file `scrubberVersion`, `rulesDigest`, counts, and SHA256 before and after digests) into a separate folder without touching original transcripts:

```bash
npx agentshunt scrub --output-dir ./scrubbed-logs
```

To clean dirty transcripts in place after saving `.agentshunt.bak` backups and verifying every rewritten line with `JSON.parse`:

```bash
npx agentshunt scrub --write
```

Remind the user that scrubbing cleans local files, while any `ROTATE HIGH` credential that already synced to cloud backups or exports should still be rotated.

## 3. Measure MCP Server Token Tax and Connect via Stdio MCP

Measure per turn tool schema token overhead, `outputSchema` share, and `tools/list` ordering determinism across your `.mcp.json`, `~/.claude.json`, or standalone MCP servers:

```bash
npx agentshunt mcp-audit
npx agentshunt mcp-audit --server memory -- npx -y @modelcontextprotocol/server-memory
```

Expose all six offline audit, cache break, secret scan, MCP tool schema drift, transcript scrub, and MCP token tax tools directly inside Claude Code or any MCP client:

```bash
claude mcp add agentshunt -- npx -y agentshunt mcp
```

Use `check_mcp_schema_drift` in CI or during harness refactors to separate pure MCP tool arrival order permutations from intentional schema edits.

## 4. Install the Local Git Pre Push Guard

Prevent accidental commits or pushes of `.agentshunt.bak` backups, raw session logs, or leaked credentials:

```bash
npx agentshunt hook install
```

Remove the hook cleanly at any time with `npx agentshunt hook uninstall`.
