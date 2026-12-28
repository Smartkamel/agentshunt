import React, { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Flame
} from "lucide-react";
import type { ContextBucket, TurnRecord } from "../types";
import {
  formatDeltaTokens,
  formatPercent,
  formatTokens,
  formatUsd
} from "../utils/format";

interface ContextDiffViewProps {
  turn: TurnRecord;
}

const BUCKET_META: Array<{
  key: ContextBucket;
  label: string;
  color: string;
}> = [
  { key: "system", label: "System", color: "var(--bucket-system)" },
  { key: "tools", label: "Tool schemas", color: "var(--bucket-tools)" },
  { key: "history", label: "History", color: "var(--bucket-history)" },
  { key: "tool_results", label: "Tool results", color: "var(--bucket-tool-results)" },
  { key: "user", label: "User input", color: "var(--bucket-user)" }
];

export const ContextDiffView: React.FC<ContextDiffViewProps> = ({ turn }) => {
  const { contextDiff } = turn;
  const { breakdown, cacheDiagnosis, items, largestGrowth } = contextDiff;
  const [expandedItems, setExpandedItems] = useState<Record<number, boolean>>({
    0: true
  });

  const toggleItem = (idx: number) => {
    setExpandedItems((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Prompt Cache Breakpoint Diagnosis */}
      {cacheDiagnosis.status === "cache_broken" ? (
        <div className="alert-panel amber">
          <div className="alert-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <AlertTriangle size={15} />
              Prompt cache broken at {cacheDiagnosis.breakLocation ?? "prefix"}
            </span>
            <span className="mono" style={{ fontSize: 12, display: "inline-flex", gap: 10 }}>
              <span>+{formatUsd(cacheDiagnosis.estimatedPenaltyUsd)} penalty</span>
              <span>{formatTokens(cacheDiagnosis.invalidatedTokens)} tok invalidated</span>
            </span>
          </div>
          <div style={{ color: "var(--ink-primary)", fontSize: 12.5 }}>
            {cacheDiagnosis.reason}
          </div>
          {cacheDiagnosis.toolDrift && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              {cacheDiagnosis.toolDrift.reordered && (
                <span className="badge badge-amber">
                  MCP / tools reordered
                </span>
              )}
              {cacheDiagnosis.toolDrift.addedTools.map((name) => (
                <span key={`add_${name}`} className="badge badge-emerald mono">
                  +{name}
                </span>
              ))}
              {cacheDiagnosis.toolDrift.removedTools.map((name) => (
                <span key={`rem_${name}`} className="badge badge-crimson mono">
                  -{name}
                </span>
              ))}
              {cacheDiagnosis.toolDrift.modifiedTools.map((name) => (
                <span key={`mod_${name}`} className="badge badge-amber mono">
                  ~{name}
                </span>
              ))}
            </div>
          )}
          {cacheDiagnosis.diffLines && cacheDiagnosis.diffLines.length > 0 && (
            <div className="diff-box" style={{ marginTop: 4 }}>
              {cacheDiagnosis.diffLines.map((line, i) => (
                <div key={i} className={`diff-line ${line.type}`}>
                  <span className="diff-gutter">
                    {line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}
                  </span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : cacheDiagnosis.status === "cache_hit" ? (
        <div className="alert-panel emerald">
          <div className="alert-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <CheckCircle2 size={15} />
              Prompt cache prefix intact ({formatPercent(cacheDiagnosis.cacheHitRatio)} hit)
            </span>
            <span className="mono" style={{ fontSize: 12 }}>
              {formatUsd(turn.cost.savedByCacheUsd)} saved on this turn
            </span>
          </div>
          <div style={{ color: "var(--ink-secondary)", fontSize: 12.5 }}>
            {cacheDiagnosis.reason}
          </div>
        </div>
      ) : (
        <div className="alert-panel">
          <div className="alert-head" style={{ color: "var(--ink-primary)" }}>
            <span>
              {cacheDiagnosis.status === "first_turn"
                ? "Initial turn (establishing prompt cache prefix)"
                : "Prompt cache miss"}
            </span>
            <span className="mono" style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
              {formatPercent(cacheDiagnosis.cacheHitRatio)} hit
            </span>
          </div>
          {cacheDiagnosis.reason && (
            <div style={{ color: "var(--ink-secondary)", fontSize: 12.5 }}>
              {cacheDiagnosis.reason}
            </div>
          )}
        </div>
      )}

      {/* Context Window Composition Bar */}
      <div className="section-block">
        <div className="section-head">
          <span>Context window composition</span>
          <span className="mono" style={{ color: "var(--ink-secondary)", fontWeight: 500 }}>
            {formatTokens(breakdown.totalTokens)} total (
            {formatDeltaTokens(contextDiff.deltaTokens)} vs prev turn)
          </span>
        </div>
        <div className="section-content">
          <div className="context-bar" role="img" aria-label="Context token breakdown">
            {BUCKET_META.map((b) => {
              const tokens = breakdown.buckets[b.key];
              if (tokens <= 0 || breakdown.totalTokens <= 0) return null;
              const pct = Math.max(1.2, (tokens / breakdown.totalTokens) * 100);
              return (
                <div
                  key={b.key}
                  style={{ width: `${pct}%`, background: b.color }}
                  title={`${b.label}: ${tokens.toLocaleString()} tokens (${Math.round(pct)}%)`}
                />
              );
            })}
          </div>
          <div className="context-legend mono">
            {BUCKET_META.map((b) => {
              const tokens = breakdown.buckets[b.key];
              const pct =
                breakdown.totalTokens > 0
                  ? Math.round((tokens / breakdown.totalTokens) * 100)
                  : 0;
              return (
                <span key={b.key} className="legend-item">
                  <span
                    className="legend-swatch"
                    style={{ background: b.color }}
                  />
                  <span>{b.label}</span>
                  <strong style={{ color: "var(--ink-primary)" }}>
                    {formatTokens(tokens)}
                  </strong>
                  <span style={{ color: "var(--ink-muted)" }}>({pct}%)</span>
                </span>
              );
            })}
          </div>
        </div>
      </div>

      {/* Biggest Bloat Callout */}
      {largestGrowth && largestGrowth.deltaTokens >= 500 && (
        <div className="alert-panel" style={{ borderColor: "rgba(245, 158, 11, 0.35)" }}>
          <div className="alert-head" style={{ color: "var(--accent-amber)" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Flame size={14} />
              Largest context growth on this turn
            </span>
            <span className="mono">
              +{formatTokens(largestGrowth.deltaTokens)} tokens
            </span>
          </div>
          <div className="mono" style={{ fontSize: 12, color: "var(--ink-primary)" }}>
            {largestGrowth.label} ({largestGrowth.bucket})
          </div>
        </div>
      )}

      {/* Segment-by-Segment Context Diff */}
      <div className="section-block">
        <div className="section-head">
          <span>
            Changes since previous turn ({items.length})
          </span>
          <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
            {contextDiff.previousTurnId ? `vs ${contextDiff.previousTurnId}` : "first turn"}
          </span>
        </div>
        <div
          className="section-content"
          style={{ display: "flex", flexDirection: "column", gap: 8 }}
        >
          {items.length === 0 ? (
            <div style={{ color: "var(--ink-secondary)", fontSize: 12.5 }}>
              Identical context segments compared to the previous turn.
            </div>
          ) : (
            items.map((item, idx) => {
              const isOpen = Boolean(expandedItems[idx]);
              const hasLines = Boolean(item.lines && item.lines.length > 0);
              return (
                <div key={`${item.label}_${idx}`} className="diff-item">
                  <button
                    type="button"
                    className="diff-item-head"
                    onClick={() => toggleItem(idx)}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 7,
                        minWidth: 0
                      }}
                    >
                      {hasLines ? (
                        isOpen ? (
                          <ChevronDown size={13} />
                        ) : (
                          <ChevronRight size={13} />
                        )
                      ) : null}
                      <span
                        className={`badge ${
                          item.change === "added"
                            ? "badge-emerald"
                            : item.change === "removed"
                              ? "badge-crimson"
                              : "badge-amber"
                        }`}
                      >
                        {item.change}
                      </span>
                      <span className="mono" style={{ fontSize: 12, fontWeight: 500 }}>
                        {item.label}
                      </span>
                      <span className="badge badge-neutral">{item.bucket}</span>
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color:
                          item.deltaTokens > 0
                            ? "var(--accent-amber)"
                            : item.deltaTokens < 0
                              ? "var(--accent-emerald)"
                              : "var(--ink-secondary)"
                      }}
                    >
                      {formatDeltaTokens(item.deltaTokens)} tok
                    </span>
                  </button>

                  {isOpen && (
                    <div className="diff-item-body">
                      {hasLines && item.lines ? (
                        <div className="diff-box">
                          {item.lines.map((line, lineIdx) => (
                            <div key={lineIdx} className={`diff-line ${line.type}`}>
                              <span className="diff-gutter">
                                {line.type === "add"
                                  ? "+"
                                  : line.type === "remove"
                                    ? "-"
                                    : " "}
                              </span>
                              <span>{line.text}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div
                          className="mono"
                          style={{ fontSize: 11.5, color: "var(--ink-secondary)" }}
                        >
                          {item.preview}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
