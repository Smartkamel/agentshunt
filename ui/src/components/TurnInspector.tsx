import React, { useState } from "react";
import {
  Check,
  Copy,
  ShieldBan,
  Terminal
} from "lucide-react";
import type { ArmedSecretSummary, FirewallConfig, TurnRecord } from "../types";
import {
  formatMs,
  formatTime,
  formatTokens,
  formatUsd
} from "../utils/format";
import { ContextDiffView } from "./ContextDiffView";
import { SecretsView } from "./SecretsView";

export type InspectorTab =
  | "overview"
  | "diff"
  | "secrets"
  | "messages"
  | "raw";

interface TurnInspectorProps {
  turn: TurnRecord;
  activeTab: InspectorTab;
  armedSecrets: ArmedSecretSummary[];
  config: FirewallConfig;
  onTabChange: (tab: InspectorTab) => void;
  onUpdateConfig: (patch: Partial<FirewallConfig>) => void;
  onAddSecret: (label: string, value: string) => Promise<void>;
}

export const TurnInspector: React.FC<TurnInspectorProps> = ({
  turn,
  activeTab,
  armedSecrets,
  config,
  onTabChange,
  onUpdateConfig,
  onAddSecret
}) => {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  };

  const cacheBroken = turn.contextDiff.cacheDiagnosis.status === "cache_broken";
  const secretHits = turn.redactions.reduce((s, r) => s + r.outboundCount, 0);

  return (
    <>
      <div className="inspector-header">
        <div className="inspector-title-row">
          <div className="inspector-title">
            <span className="mono">Turn #{turn.turnNumber}</span>
            <span className="badge badge-neutral">{turn.provider}</span>
            <span className="mono" style={{ color: "var(--accent-cyan)", fontWeight: 500 }}>
              {turn.model}
            </span>
            <span
              className={`badge ${
                turn.status === "blocked" || turn.status === "error"
                  ? "badge-crimson"
                  : turn.status === "replayed"
                    ? "badge-emerald"
                    : "badge-cyan"
              }`}
            >
              {turn.httpStatus || turn.status}
            </span>
          </div>
          <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
            {formatTime(turn.timestamp)}
          </span>
        </div>

        <div className="inspector-metrics">
          <span className="metric-pair">
            <span>TTFT</span>
            <strong>{turn.ttftMs !== null ? formatMs(turn.ttftMs) : "0ms"}</strong>
          </span>
          <span className="metric-pair">
            <span>Total</span>
            <strong>{formatMs(turn.latencyMs)}</strong>
          </span>
          <span className="metric-pair">
            <span>Input</span>
            <strong>{formatTokens(turn.usage.inputTokens)}</strong>
          </span>
          <span className="metric-pair">
            <span>Cache read</span>
            <strong style={{ color: "var(--accent-cyan)" }}>
              {formatTokens(turn.usage.cacheReadTokens)}
            </strong>
          </span>
          <span className="metric-pair">
            <span>Output</span>
            <strong>{formatTokens(turn.usage.outputTokens)}</strong>
          </span>
          <span className="metric-pair">
            <span>Cost</span>
            <strong>{formatUsd(turn.cost.totalUsd)}</strong>
          </span>
        </div>
      </div>

      <nav className="inspector-tabs" aria-label="Turn inspection tabs">
        <button
          type="button"
          className={`tab-btn ${activeTab === "overview" ? "active" : ""}`}
          onClick={() => onTabChange("overview")}
        >
          Overview
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "diff" ? "active" : ""}`}
          onClick={() => onTabChange("diff")}
        >
          Context Diff & Cache
          {cacheBroken && <span className="tab-count alert">broken</span>}
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "secrets" ? "active" : ""}`}
          onClick={() => onTabChange("secrets")}
        >
          Secrets Vault
          {secretHits > 0 && <span className="tab-count safe">{secretHits}</span>}
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "messages" ? "active" : ""}`}
          onClick={() => onTabChange("messages")}
        >
          Segments
          <span className="tab-count">
            {turn.contextDiff.breakdown.segments.length}
          </span>
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "raw" ? "active" : ""}`}
          onClick={() => onTabChange("raw")}
        >
          Raw JSON
        </button>
      </nav>

      <div className="inspector-body">
        {activeTab === "overview" && (
          <>
            {turn.status === "blocked" && (
              <div className="alert-panel crimson">
                <div className="alert-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <ShieldBan size={15} />
                    Blocked by AgentShunt Firewall ({turn.firewall.rule})
                  </span>
                  <span className="mono">HTTP {turn.httpStatus}</span>
                </div>
                <div style={{ color: "var(--ink-primary)", fontSize: 12.5 }}>
                  {turn.firewall.reason ?? turn.errorMessage}
                </div>
              </div>
            )}

            {turn.status === "error" && turn.errorMessage && (
              <div className="alert-panel crimson">
                <div className="alert-head">Upstream error</div>
                <div className="mono" style={{ fontSize: 12 }}>
                  {turn.errorMessage}
                </div>
              </div>
            )}

            {/* Cost & Token Breakdown Grid */}
            <div className="kv-grid">
              <div className="kv-cell">
                <span className="kv-label">Turn cost</span>
                <span className="kv-value">{formatUsd(turn.cost.totalUsd)}</span>
              </div>
              <div className="kv-cell">
                <span className="kv-label">Saved by cache</span>
                <span className="kv-value" style={{ color: "var(--accent-emerald)" }}>
                  {formatUsd(turn.cost.savedByCacheUsd)}
                </span>
              </div>
              <div className="kv-cell">
                <span className="kv-label">Uncached input</span>
                <span className="kv-value">
                  {formatTokens(turn.usage.inputTokens)} ({formatUsd(turn.cost.inputUsd)})
                </span>
              </div>
              <div className="kv-cell">
                <span className="kv-label">Output</span>
                <span className="kv-value">
                  {formatTokens(turn.usage.outputTokens)} ({formatUsd(turn.cost.outputUsd)})
                </span>
              </div>
            </div>

            {turn.thinkingText && (
              <div className="section-block">
                <div className="section-head">
                  <span>Model thinking trace</span>
                </div>
                <div className="section-content">
                  <pre className="code-pre" style={{ color: "var(--ink-secondary)" }}>
                    {turn.thinkingText}
                  </pre>
                </div>
              </div>
            )}

            {turn.responseText && (
              <div className="section-block">
                <div className="section-head">
                  <span>Assistant response</span>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => copyText("resp", turn.responseText)}
                  >
                    {copiedKey === "resp" ? <Check size={12} /> : <Copy size={12} />}
                    {copiedKey === "resp" ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="section-content">
                  <pre className="code-pre">{turn.responseText}</pre>
                </div>
              </div>
            )}

            {turn.responseToolCalls.length > 0 && (
              <div className="section-block">
                <div className="section-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Terminal size={13} />
                    Tool calls emitted ({turn.responseToolCalls.length})
                  </span>
                </div>
                <div
                  className="section-content"
                  style={{ display: "flex", flexDirection: "column", gap: 8 }}
                >
                  {turn.responseToolCalls.map((tc, i) => (
                    <div key={`${tc.name}_${i}`} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span className="badge badge-cyan">{tc.name}</span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                          sig {tc.argumentsHash}
                        </span>
                      </div>
                      <pre className="code-pre">{tc.rawArguments}</pre>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {activeTab === "diff" && <ContextDiffView turn={turn} />}

        {activeTab === "secrets" && (
          <SecretsView
            turn={turn}
            armedSecrets={armedSecrets}
            config={config}
            onUpdateConfig={onUpdateConfig}
            onAddSecret={onAddSecret}
          />
        )}

        {activeTab === "messages" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {turn.contextDiff.breakdown.segments.map((seg) => (
              <div key={seg.id} className="section-block">
                <div className="section-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span className="badge badge-neutral">{seg.bucket}</span>
                    <span className="mono">{seg.label}</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-secondary)", display: "inline-flex", gap: 10 }}>
                    <span>{formatTokens(seg.tokens)} tok</span>
                    <span>{seg.chars.toLocaleString()} chars</span>
                  </span>
                </div>
                <div className="section-content">
                  <pre className="code-pre">{seg.fullText}</pre>
                </div>
              </div>
            ))}
          </div>
        )}

        {activeTab === "raw" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className="section-block">
              <div className="section-head">
                <span>Outbound request (sanitized)</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() =>
                    copyText("reqJson", JSON.stringify(turn.requestSanitized, null, 2))
                  }
                >
                  {copiedKey === "reqJson" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "reqJson" ? "Copied" : "Copy JSON"}
                </button>
              </div>
              <div className="section-content">
                <pre className="code-pre">
                  {JSON.stringify(turn.requestSanitized, null, 2)}
                </pre>
              </div>
            </div>

            <div className="section-block">
              <div className="section-head">
                <span>Response payload (sanitized)</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() =>
                    copyText(
                      "resJson",
                      JSON.stringify(turn.responseSanitized, null, 2)
                    )
                  }
                >
                  {copiedKey === "resJson" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "resJson" ? "Copied" : "Copy JSON"}
                </button>
              </div>
              <div className="section-content">
                <pre className="code-pre">
                  {JSON.stringify(turn.responseSanitized, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
