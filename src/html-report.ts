import type { AuditReport } from "./audit.js";

export interface HtmlReportOptions {
  title?: string;
  generatedAt?: string;
  privacySafe?: boolean;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function formatTokensCompact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/**
 * Renders a self contained, offline interactive single file HTML audit report
 * with zero external dependencies, strict XSS escaping, searchable session table,
 * filterable cache break incidents, and one click JSON export.
 */
export function renderAuditReportHtml(
  report: AuditReport,
  options?: HtmlReportOptions
): string {
  const privacySafe = options?.privacySafe ?? false;
  const title = options?.title ?? "AgentShunt Local Session Audit Report";
  const generatedAt = options?.generatedAt ?? new Date().toISOString();

  const labelMap = new Map<string, string>();
  const sanitizedSessions = report.sessions.map((s, idx) => {
    const anonLabel = `Session #${idx + 1} (${s.source})`;
    labelMap.set(s.filePath, anonLabel);
    labelMap.set(s.label, anonLabel);
    return {
      label: privacySafe ? anonLabel : s.label,
      source: s.source,
      turns: s.turns,
      totalUsd: s.totalUsd,
      savedByCacheUsd: s.savedByCacheUsd,
      wastedOnCacheUsd: s.wastedOnCacheUsd,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cacheReadTokens: s.cacheReadTokens,
      cacheWriteTokens: s.cacheWriteTokens,
      cacheHitRatio: s.cacheHitRatio,
      idleExpiryCount: s.idleExpiryCount,
      prefixBreakCount: s.prefixBreakCount,
      loopCount: s.loopCount,
      secretFindings: s.secretFindings
    };
  });

  const sanitizedCacheIncidents = report.cacheIncidents.map((inc) => ({
    kind: inc.kind,
    sessionLabel: privacySafe
      ? (labelMap.get(inc.filePath) ?? labelMap.get(inc.sessionLabel) ?? "Redacted session")
      : inc.sessionLabel,
    turnIndex: inc.turnIndex,
    model: inc.model,
    idleMinutes: inc.idleMinutes,
    reloadedTokens: inc.reloadedTokens,
    wastedUsd: inc.wastedUsd,
    reason: inc.reason
  }));

  const sanitizedLoops = report.loopIncidents.map((lp) => ({
    sessionLabel: privacySafe
      ? (labelMap.get(lp.filePath) ?? labelMap.get(lp.sessionLabel) ?? "Redacted session")
      : lp.sessionLabel,
    toolName: lp.toolName,
    repeats: lp.repeats
  }));

  const sanitizedSecrets = report.secretSummaries.map((sec) => ({
    category: sec.category,
    label: sec.label,
    occurrences: sec.occurrences,
    distinctSecrets: sec.distinctSecrets,
    rotationPriority: sec.rotationPriority,
    jwtBreakdown: sec.jwtBreakdown,
    sampleMasked: privacySafe ? "[omitted in privacy mode]" : sec.sampleMasked
  }));

  const totalSecretHits = sanitizedSecrets.reduce((sum, s) => sum + s.occurrences, 0);
  const totalPromptTokens =
    report.totalInputTokens + report.totalCacheReadTokens + report.totalCacheWriteTokens;
  const cacheHitPct = (report.overallCacheHitRatio * 100).toFixed(1);
  const totalCacheBreaks =
    report.idleExpiryCount + report.prefixBreakCount + report.tailBreakCount;

  const clientPayload = {
    generatedAt,
    privacySafe,
    summary: {
      scannedFiles: report.scannedFiles,
      sessionsWithUsage: report.sessionsWithUsage,
      totalTurns: report.totalTurns,
      totalUsd: report.totalUsd,
      savedByCacheUsd: report.savedByCacheUsd,
      wastedOnCacheUsd: report.wastedOnCacheUsd,
      idleExpiryCount: report.idleExpiryCount,
      idleExpiryWastedUsd: report.idleExpiryWastedUsd,
      prefixBreakCount: report.prefixBreakCount,
      prefixBreakWastedUsd: report.prefixBreakWastedUsd,
      tailBreakCount: report.tailBreakCount,
      tailBreakWastedUsd: report.tailBreakWastedUsd,
      overallCacheHitRatio: report.overallCacheHitRatio,
      totalInputTokens: report.totalInputTokens,
      totalOutputTokens: report.totalOutputTokens,
      totalCacheReadTokens: report.totalCacheReadTokens,
      totalCacheWriteTokens: report.totalCacheWriteTokens,
      loopCount: sanitizedLoops.length,
      secretFindings: totalSecretHits
    },
    sessions: sanitizedSessions,
    cacheIncidents: sanitizedCacheIncidents,
    loopIncidents: sanitizedLoops,
    secretSummaries: sanitizedSecrets
  };

  // Pre-render top 8 sessions bar chart for instant no-JS visibility too
  const topSessions = sanitizedSessions.slice(0, 8);
  const maxSessionScale = Math.max(
    0.0001,
    ...topSessions.map((s) => Math.max(s.totalUsd, s.savedByCacheUsd, s.wastedOnCacheUsd))
  );
  const barsHtml =
    topSessions.length === 0
      ? `<div class="empty">No sessions with token usage were found in the scanned log files.</div>`
      : topSessions
          .map((s) => {
            const spendW = Math.max(2, Math.round((s.totalUsd / maxSessionScale) * 100));
            const savedW = Math.round((s.savedByCacheUsd / maxSessionScale) * 100);
            const wasteW = Math.round((s.wastedOnCacheUsd / maxSessionScale) * 100);
            return `
          <div class="bar-row">
            <div class="bar-meta">
              <span class="bar-label" title="${escapeHtml(s.label)}">${escapeHtml(s.label)}</span>
              <span class="bar-vals">
                <span class="tag-neutral">$${s.totalUsd.toFixed(4)} spent</span>
                <span class="tag-good">$${s.savedByCacheUsd.toFixed(4)} saved</span>
                ${s.wastedOnCacheUsd > 0 ? `<span class="tag-warn">$${s.wastedOnCacheUsd.toFixed(4)} wasted</span>` : ""}
              </span>
            </div>
            <div class="bar-tracks">
              <div class="track"><div class="fill fill-spend" style="width:${spendW}%"></div></div>
              ${savedW > 0 ? `<div class="track"><div class="fill fill-saved" style="width:${savedW}%"></div></div>` : ""}
              ${wasteW > 0 ? `<div class="track"><div class="fill fill-waste" style="width:${wasteW}%"></div></div>` : ""}
            </div>
          </div>`;
          })
          .join("");

  const sessionsRowsFallback =
    sanitizedSessions.length === 0
      ? `<tr><td colspan="9" class="empty-cell">No sessions found.</td></tr>`
      : sanitizedSessions
          .map(
            (s) => `<tr>
            <td class="mono cell-label" title="${escapeHtml(s.label)}">${escapeHtml(s.label)}</td>
            <td><span class="pill pill-src">${escapeHtml(s.source)}</span></td>
            <td class="num">${s.turns}</td>
            <td class="num">$${s.totalUsd.toFixed(4)}</td>
            <td class="num">${(s.cacheHitRatio * 100).toFixed(1)}%</td>
            <td class="num good">$${s.savedByCacheUsd.toFixed(4)}</td>
            <td class="num ${s.wastedOnCacheUsd > 0 ? "warn" : ""}">$${s.wastedOnCacheUsd.toFixed(4)}</td>
            <td class="num ${s.loopCount > 0 ? "bad" : ""}">${s.loopCount}</td>
            <td class="num ${s.secretFindings > 0 ? "bad" : ""}">${s.secretFindings}</td>
          </tr>`
          )
          .join("");

  const incidentsFallback =
    sanitizedCacheIncidents.length === 0
      ? `<div class="empty">No prompt cache cold reloads or prefix breaks detected.</div>`
      : sanitizedCacheIncidents
          .slice(0, 50)
          .map((inc) => {
            const badge =
              inc.kind === "idle_expiry"
                ? `<span class="pill pill-idle">IDLE TTL</span>`
                : inc.kind === "tail_break"
                  ? `<span class="pill pill-tail">TAIL DROP</span>`
                  : `<span class="pill pill-break">HEAD BREAK</span>`;
            return `<div class="incident-card" data-kind="${escapeHtml(inc.kind)}">
              <div class="incident-head">
                ${badge}
                <strong class="warn">$${inc.wastedUsd.toFixed(4)} wasted</strong>
                <span class="muted">${inc.reloadedTokens.toLocaleString()} tokens · turn #${inc.turnIndex} · ${escapeHtml(inc.model)}</span>
                <span class="mono muted">${escapeHtml(inc.sessionLabel)}</span>
              </div>
              <div class="incident-reason">${escapeHtml(inc.reason)}</div>
            </div>`;
          })
          .join("");

  const loopsHtml =
    sanitizedLoops.length === 0
      ? `<div class="empty">No repeated identical tool loops (3x+) detected.</div>`
      : sanitizedLoops
          .map(
            (lp) => `<div class="list-item">
              <span class="pill pill-bad">${lp.repeats}x LOOP</span>
              <code class="mono">${escapeHtml(lp.toolName)}</code>
              <span class="muted">in ${escapeHtml(lp.sessionLabel)}</span>
            </div>`
          )
          .join("");

  const secretsHtml =
    sanitizedSecrets.length === 0
      ? `<div class="empty">No unredacted secret patterns spotted in scanned logs.</div>`
      : sanitizedSecrets
          .map((sec) => {
            const prioPill =
              sec.rotationPriority === "low"
                ? `<span class="pill pill-idle">ROTATE LOW</span>`
                : `<span class="pill pill-bad">ROTATE HIGH</span>`;
            const distinctText =
              typeof sec.distinctSecrets === "number"
                ? `, ${sec.distinctSecrets} distinct`
                : "";
            return `<div class="list-item">
              <span class="pill pill-bad">${escapeHtml(sec.category)}</span>
              ${prioPill}
              <strong>${escapeHtml(sec.label)}</strong>
              <span class="muted">${sec.occurrences} hit(s)${distinctText}</span>
              <code class="mono muted">${escapeHtml(sec.sampleMasked)}</code>
            </div>`;
          })
          .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #070d1b;
      --surface: #0f172a;
      --surface-2: #111c33;
      --border: #1e293b;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --good: #4ade80;
      --warn: #fbbf24;
      --bad: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: radial-gradient(circle at top right, #111c38 0%, var(--bg) 52%);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
      padding: 28px 20px 56px;
    }
    .wrap { max-width: 1180px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      margin-bottom: 24px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--border);
    }
    .eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.28);
      border-radius: 999px;
      padding: 4px 12px;
      margin-bottom: 10px;
    }
    h1 { margin: 0 0 6px; font-size: 28px; letter-spacing: -0.02em; }
    .subtitle { margin: 0; color: var(--muted); font-size: 14px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; }
    button {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    button:hover { border-color: var(--accent); background: #162444; }
    button.active { background: rgba(56, 189, 248, 0.18); border-color: var(--accent); color: var(--accent); }
    .btn-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      text-decoration: none;
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 600;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .btn-link:hover { border-color: var(--accent); background: #162444; }
    .star-btn {
      background: rgba(251, 191, 36, 0.14);
      border-color: rgba(251, 191, 36, 0.45);
      color: #fde68a;
    }
    .star-btn:hover { background: rgba(251, 191, 36, 0.24); border-color: var(--warn); }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 14px;
      margin-bottom: 24px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px 18px;
    }
    .kpi-label {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .kpi-val { font-size: 28px; font-weight: 800; letter-spacing: -0.02em; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .good { color: var(--good); }
    .warn { color: var(--warn); }
    .bad { color: var(--bad); }
    .accent { color: var(--accent); }
    .muted { color: var(--muted); }
    .mono { font-family: var(--mono); }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 20px;
      margin-bottom: 20px;
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 16px;
    }
    .panel h2 { margin: 0; font-size: 17px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    input[type="search"] {
      background: var(--bg);
      color: var(--text);
      border: 1px solid #334155;
      border-radius: 9px;
      padding: 8px 12px;
      font-size: 13px;
      min-width: 220px;
    }
    input[type="search"]:focus { outline: none; border-color: var(--accent); }
    .bar-row { margin-bottom: 14px; }
    .bar-row:last-child { margin-bottom: 0; }
    .bar-meta {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      font-size: 13px;
      margin-bottom: 6px;
    }
    .bar-label {
      font-family: var(--mono);
      max-width: 520px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bar-vals { display: flex; gap: 10px; font-size: 12px; }
    .tag-neutral { color: var(--text); }
    .tag-good { color: var(--good); }
    .tag-warn { color: var(--warn); }
    .bar-tracks { display: flex; flex-direction: column; gap: 4px; }
    .track { height: 7px; background: #162033; border-radius: 999px; overflow: hidden; }
    .fill { height: 100%; border-radius: 999px; }
    .fill-spend { background: var(--accent); }
    .fill-saved { background: var(--good); }
    .fill-waste { background: var(--warn); }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      white-space: nowrap;
    }
    th {
      color: var(--muted);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      cursor: pointer;
      user-select: none;
    }
    th:hover { color: var(--text); }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    td.cell-label { max-width: 300px; overflow: hidden; text-overflow: ellipsis; }
    .pill {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      letter-spacing: 0.04em;
    }
    .pill-src { background: #1e293b; color: #cbd5e1; }
    .pill-idle { background: rgba(251, 191, 36, 0.16); color: var(--warn); }
    .pill-tail { background: rgba(56, 189, 248, 0.16); color: var(--accent); }
    .pill-break { background: rgba(248, 113, 113, 0.16); color: var(--bad); }
    .pill-bad { background: rgba(248, 113, 113, 0.16); color: var(--bad); }
    .incident-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 14px;
      margin-bottom: 10px;
    }
    .incident-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      font-size: 13px;
      margin-bottom: 4px;
    }
    .incident-reason { font-size: 13px; color: #cbd5e1; }
    .split-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 20px;
    }
    .list-item {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
    }
    .list-item:last-child { border-bottom: none; }
    .empty, .empty-cell { color: var(--muted); font-size: 13px; padding: 12px 0; text-align: center; }
    footer {
      margin-top: 28px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      color: var(--muted);
    }
    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: #0f172a;
      border: 1px solid var(--accent);
      color: var(--text);
      padding: 10px 16px;
      border-radius: 10px;
      font-size: 13px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease;
    }
    .toast.show { opacity: 1; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <div class="eyebrow">AgentShunt Session Audit${privacySafe ? " · Privacy Safe Mode" : ""}</div>
        <h1>${escapeHtml(title)}</h1>
        <p class="subtitle">
          Scanned ${report.scannedFiles.toLocaleString()} log files · ${report.sessionsWithUsage.toLocaleString()} sessions · ${report.totalTurns.toLocaleString()} turns · Generated ${escapeHtml(generatedAt)}
        </p>
      </div>
      <div class="actions">
        <a class="btn-link star-btn" href="https://github.com/Smartkamel/agentshunt" target="_blank" rel="noopener noreferrer">&#9733; Star on GitHub</a>
        <button id="btn-copy" type="button">Copy Summary</button>
        <button id="btn-download" type="button">Download JSON</button>
      </div>
    </header>

    <section class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Estimated Spend</div>
        <div class="kpi-val">$${report.totalUsd.toFixed(2)}</div>
        <div class="kpi-sub">API list pricing</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Saved by Prompt Cache</div>
        <div class="kpi-val good">$${report.savedByCacheUsd.toFixed(2)}</div>
        <div class="kpi-sub">${cacheHitPct}% prompt cache hit rate</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Wasted on Cache Breaks</div>
        <div class="kpi-val warn">$${report.wastedOnCacheUsd.toFixed(2)}</div>
        <div class="kpi-sub">${totalCacheBreaks} events (${report.idleExpiryCount} idle, ${report.prefixBreakCount} head, ${report.tailBreakCount} tail)</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Repeated Tool Loops</div>
        <div class="kpi-val ${sanitizedLoops.length > 0 ? "bad" : "good"}">${sanitizedLoops.length}</div>
        <div class="kpi-sub">3x+ identical tool retries</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Unredacted Secret Hits</div>
        <div class="kpi-val ${totalSecretHits > 0 ? "bad" : "good"}">${totalSecretHits}</div>
        <div class="kpi-sub">Masked findings in logs</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Prompt Tokens</div>
        <div class="kpi-val accent">${formatTokensCompact(totalPromptTokens)}</div>
        <div class="kpi-sub">${formatTokensCompact(report.totalOutputTokens)} output tokens</div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Top Sessions: Spend vs Cache Savings &amp; Waste</h2>
        <span class="muted" style="font-size:12px;">Blue = spend · Green = saved · Amber = wasted</span>
      </div>
      <div id="chart-bars">${barsHtml}</div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Sessions Breakdown</h2>
        <div class="controls">
          <input id="session-search" type="search" placeholder="Filter by session or source..." />
          <button class="src-btn active" data-src="all" type="button">All</button>
          <button class="src-btn" data-src="claude-code" type="button">Claude Code</button>
          <button class="src-btn" data-src="codex" type="button">Codex</button>
          <button class="src-btn" data-src="agentshunt" type="button">AgentShunt</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th data-sort="label">Session</th>
              <th data-sort="source">Source</th>
              <th class="num" data-sort="turns">Turns</th>
              <th class="num" data-sort="totalUsd">Spend</th>
              <th class="num" data-sort="cacheHitRatio">Cache Hit</th>
              <th class="num" data-sort="savedByCacheUsd">Saved</th>
              <th class="num" data-sort="wastedOnCacheUsd">Wasted</th>
              <th class="num" data-sort="loopCount">Loops</th>
              <th class="num" data-sort="secretFindings">Secrets</th>
            </tr>
          </thead>
          <tbody id="sessions-tbody">${sessionsRowsFallback}</tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Prompt Cache Break &amp; Cold Reload Incidents</h2>
        <div class="controls">
          <button class="inc-btn active" data-kind="all" type="button">All (${sanitizedCacheIncidents.length})</button>
          <button class="inc-btn" data-kind="idle_expiry" type="button">Idle TTL (${report.idleExpiryCount})</button>
          <button class="inc-btn" data-kind="prefix_break" type="button">Head Break (${report.prefixBreakCount})</button>
          <button class="inc-btn" data-kind="tail_break" type="button">Tail Drop (${report.tailBreakCount})</button>
        </div>
      </div>
      <div id="incidents-list">${incidentsFallback}</div>
    </section>

    <div class="split-grid">
      <section class="panel">
        <div class="panel-head">
          <h2>Runaway Tool Loops</h2>
        </div>
        <div>${loopsHtml}</div>
      </section>
      <section class="panel">
        <div class="panel-head">
          <h2>Masked Secret Findings</h2>
        </div>
        <div>${secretsHtml}</div>
      </section>
    </div>

    <footer>
      <span>Generated offline by AgentShunt · 100% local, zero cloud upload</span>
      <span class="mono">npx agentshunt -- claude</span>
    </footer>
  </div>

  <div id="toast" class="toast"></div>

  <script id="audit-data" type="application/json">${safeJsonForScript(clientPayload)}</script>
  <script>
    (function () {
      var dataEl = document.getElementById("audit-data");
      if (!dataEl) return;
      var payload = JSON.parse(dataEl.textContent || "{}");
      var sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
      var incidents = Array.isArray(payload.cacheIncidents) ? payload.cacheIncidents : [];
      var state = { query: "", source: "all", sortKey: "totalUsd", sortDir: -1, incKind: "all" };

      function esc(str) {
        return String(str)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function showToast(msg) {
        var el = document.getElementById("toast");
        if (!el) return;
        el.textContent = msg;
        el.classList.add("show");
        setTimeout(function () { el.classList.remove("show"); }, 2200);
      }

      function renderSessions() {
        var tbody = document.getElementById("sessions-tbody");
        if (!tbody) return;
        var q = state.query.toLowerCase();
        var filtered = sessions.filter(function (s) {
          if (state.source !== "all" && s.source !== state.source) return false;
          if (q && s.label.toLowerCase().indexOf(q) === -1 && s.source.toLowerCase().indexOf(q) === -1) return false;
          return true;
        });
        filtered.sort(function (a, b) {
          var av = a[state.sortKey];
          var bv = b[state.sortKey];
          if (typeof av === "string" && typeof bv === "string") {
            return av.localeCompare(bv) * state.sortDir;
          }
          return ((Number(av) || 0) - (Number(bv) || 0)) * state.sortDir;
        });
        if (filtered.length === 0) {
          tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No matching sessions.</td></tr>';
          return;
        }
        tbody.innerHTML = filtered.map(function (s) {
          return '<tr>' +
            '<td class="mono cell-label" title="' + esc(s.label) + '">' + esc(s.label) + '</td>' +
            '<td><span class="pill pill-src">' + esc(s.source) + '</span></td>' +
            '<td class="num">' + s.turns + '</td>' +
            '<td class="num">$' + s.totalUsd.toFixed(4) + '</td>' +
            '<td class="num">' + (s.cacheHitRatio * 100).toFixed(1) + '%</td>' +
            '<td class="num good">$' + s.savedByCacheUsd.toFixed(4) + '</td>' +
            '<td class="num ' + (s.wastedOnCacheUsd > 0 ? 'warn' : '') + '">$' + s.wastedOnCacheUsd.toFixed(4) + '</td>' +
            '<td class="num ' + (s.loopCount > 0 ? 'bad' : '') + '">' + s.loopCount + '</td>' +
            '<td class="num ' + (s.secretFindings > 0 ? 'bad' : '') + '">' + s.secretFindings + '</td>' +
            '</tr>';
        }).join("");
      }

      function renderIncidents() {
        var box = document.getElementById("incidents-list");
        if (!box) return;
        var filtered = incidents.filter(function (inc) {
          return state.incKind === "all" || inc.kind === state.incKind;
        });
        if (filtered.length === 0) {
          box.innerHTML = '<div class="empty">No matching cache incidents.</div>';
          return;
        }
        box.innerHTML = filtered.slice(0, 100).map(function (inc) {
          var badge = inc.kind === "idle_expiry"
            ? '<span class="pill pill-idle">IDLE TTL</span>'
            : inc.kind === "tail_break"
              ? '<span class="pill pill-tail">TAIL DROP</span>'
              : '<span class="pill pill-break">HEAD BREAK</span>';
          return '<div class="incident-card">' +
            '<div class="incident-head">' +
            badge +
            '<strong class="warn">$' + inc.wastedUsd.toFixed(4) + ' wasted</strong>' +
            '<span class="muted">' + inc.reloadedTokens.toLocaleString() + ' tokens · turn #' + inc.turnIndex + ' · ' + esc(inc.model) + '</span>' +
            '<span class="mono muted">' + esc(inc.sessionLabel) + '</span>' +
            '</div>' +
            '<div class="incident-reason">' + esc(inc.reason) + '</div>' +
            '</div>';
        }).join("");
      }

      var searchEl = document.getElementById("session-search");
      if (searchEl) {
        searchEl.addEventListener("input", function (e) {
          state.query = e.target.value || "";
          renderSessions();
        });
      }

      document.querySelectorAll(".src-btn").forEach(function (btn) {
        btn.addEventListener("click", function () {
          document.querySelectorAll(".src-btn").forEach(function (b) { b.classList.remove("active"); });
          btn.classList.add("active");
          state.source = btn.getAttribute("data-src") || "all";
          renderSessions();
        });
      });

      document.querySelectorAll("th[data-sort]").forEach(function (th) {
        th.addEventListener("click", function () {
          var key = th.getAttribute("data-sort");
          if (state.sortKey === key) state.sortDir *= -1;
          else { state.sortKey = key; state.sortDir = key === "label" || key === "source" ? 1 : -1; }
          renderSessions();
        });
      });

      document.querySelectorAll(".inc-btn").forEach(function (btn) {
        btn.addEventListener("click", function () {
          document.querySelectorAll(".inc-btn").forEach(function (b) { b.classList.remove("active"); });
          btn.classList.add("active");
          state.incKind = btn.getAttribute("data-kind") || "all";
          renderIncidents();
        });
      });

      var copyBtn = document.getElementById("btn-copy");
      if (copyBtn) {
        copyBtn.addEventListener("click", function () {
          var s = payload.summary || {};
          var text = [
            "AgentShunt Session Audit Summary",
            "Sessions: " + (s.sessionsWithUsage || 0) + " (" + (s.totalTurns || 0) + " turns)",
            "Estimated Spend: $" + Number(s.totalUsd || 0).toFixed(2),
            "Saved by Cache: $" + Number(s.savedByCacheUsd || 0).toFixed(2) + " (" + (Number(s.overallCacheHitRatio || 0) * 100).toFixed(1) + "% hit)",
            "Wasted on Cache Breaks: $" + Number(s.wastedOnCacheUsd || 0).toFixed(2),
            "Tool Loops: " + (s.loopCount || 0) + " | Secret Hits: " + (s.secretFindings || 0)
          ].join("\\n");
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
              showToast("Copied summary to clipboard");
            }).catch(function () {
              showToast("Clipboard unavailable");
            });
          } else {
            showToast("Clipboard unavailable");
          }
        });
      }

      var dlBtn = document.getElementById("btn-download");
      if (dlBtn) {
        dlBtn.addEventListener("click", function () {
          var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url;
          a.download = "agentshunt-audit-report.json";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          showToast("Downloaded JSON report");
        });
      }
    })();
  </script>
</body>
</html>
`;
}
