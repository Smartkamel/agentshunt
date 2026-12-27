import React, { useState } from "react";
import { Check, Copy, Lock } from "lucide-react";
import type { ShuntStateSnapshot } from "../types";
import { formatPercent, formatUsd } from "../utils/format";

interface StatusBarProps {
  snapshot: ShuntStateSnapshot;
  connected: boolean;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  snapshot,
  connected
}) => {
  const [copied, setCopied] = useState(false);

  const proxyBase = `http://${snapshot.proxyHost}:${snapshot.proxyPort}`;
  const exportSnippet = [
    `export ANTHROPIC_BASE_URL="${proxyBase}/anthropic"`,
    `export OPENAI_BASE_URL="${proxyBase}/openai/v1"`,
    `export GEMINI_BASE_URL="${proxyBase}/gemini"`
  ].join("\n");

  const copyEnv = () => {
    void navigator.clipboard.writeText(exportSnippet);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <footer className="statusbar mono">
      <div className="statusbar-group">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className={`live-dot ${connected ? "" : "disconnected"}`} />
          {connected ? `Proxy ${snapshot.proxyHost}:${snapshot.proxyPort}` : "Reconnecting..."}
        </span>

        <button
          type="button"
          className="btn btn-ghost"
          style={{ padding: "1px 6px", fontSize: 11 }}
          onClick={copyEnv}
          title="Copy ANTHROPIC_BASE_URL, OPENAI_BASE_URL, and GEMINI_BASE_URL exports"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? "Copied env exports" : "Copy env exports"}
        </button>

        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <Lock size={11} style={{ color: "var(--accent-emerald)" }} />
          Vault: {snapshot.armedSecrets.length} armed ({snapshot.totals.totalRedactions} scrubbed,{" "}
          {snapshot.totals.totalRestorations} restored)
        </span>
      </div>

      <div className="statusbar-group">
        <span>Cache hit: {formatPercent(snapshot.totals.cacheHitRatio)}</span>
        <span style={{ color: "var(--accent-emerald)" }}>
          Saved: {formatUsd(snapshot.totals.savedByCacheUsd + snapshot.totals.estimatedSavedByBlocksUsd)}
        </span>
        <span style={{ color: "var(--ink-muted)" }}>j/k navigate, 1-5 tabs</span>
      </div>
    </footer>
  );
};
