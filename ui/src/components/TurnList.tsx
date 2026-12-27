import React from "react";
import {
  AlertTriangle,
  Lock,
  Repeat,
  Search,
  ShieldBan
} from "lucide-react";
import type { TurnRecord } from "../types";
import {
  formatMs,
  formatPercent,
  formatTokens,
  formatUsd
} from "../utils/format";

export type TurnFilterMode = "all" | "cache_broken" | "secrets" | "blocked";

interface TurnListProps {
  turns: TurnRecord[];
  selectedTurnId: string | null;
  searchQuery: string;
  filterMode: TurnFilterMode;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onSelectTurn: (turnId: string) => void;
  onSearchChange: (q: string) => void;
  onFilterModeChange: (mode: TurnFilterMode) => void;
}

export const TurnList: React.FC<TurnListProps> = ({
  turns,
  selectedTurnId,
  searchQuery,
  filterMode,
  searchInputRef,
  onSelectTurn,
  onSearchChange,
  onFilterModeChange
}) => {
  const maxLatency = Math.max(
    500,
    ...turns.map((t) => t.latencyMs || 0)
  );

  const counts = {
    all: turns.length,
    cache_broken: turns.filter(
      (t) => t.contextDiff.cacheDiagnosis.status === "cache_broken"
    ).length,
    secrets: turns.filter((t) => t.redactions.length > 0).length,
    blocked: turns.filter((t) => t.status === "blocked").length
  };

  const filtered = turns.filter((t) => {
    if (
      filterMode === "cache_broken" &&
      t.contextDiff.cacheDiagnosis.status !== "cache_broken"
    ) {
      return false;
    }
    if (filterMode === "secrets" && t.redactions.length === 0) {
      return false;
    }
    if (filterMode === "blocked" && t.status !== "blocked") {
      return false;
    }
    if (searchQuery.trim().length > 0) {
      const q = searchQuery.toLowerCase();
      const hay = [
        t.model,
        t.provider,
        t.endpointLabel,
        t.responseText,
        ...t.responseToolCalls.map((c) => c.name),
        ...t.requestToolCalls.map((c) => c.name),
        t.firewall.rule ?? "",
        t.errorMessage ?? ""
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    }
    return true;
  });

  return (
    <>
      <div className="filter-bar">
        <div className="filter-input-wrap">
          <Search size={13} className="filter-input-icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="filter-input"
            placeholder="Filter model, tool, prompt... (/)"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
          />
        </div>
        <div className="filter-pills">
          <button
            type="button"
            className={`filter-pill ${filterMode === "all" ? "active" : ""}`}
            onClick={() => onFilterModeChange("all")}
          >
            All {counts.all}
          </button>
          <button
            type="button"
            className={`filter-pill ${filterMode === "cache_broken" ? "active" : ""}`}
            onClick={() => onFilterModeChange("cache_broken")}
          >
            Cache {counts.cache_broken}
          </button>
          <button
            type="button"
            className={`filter-pill ${filterMode === "secrets" ? "active" : ""}`}
            onClick={() => onFilterModeChange("secrets")}
          >
            Secrets {counts.secrets}
          </button>
          <button
            type="button"
            className={`filter-pill ${filterMode === "blocked" ? "active" : ""}`}
            onClick={() => onFilterModeChange("blocked")}
          >
            Blocked {counts.blocked}
          </button>
        </div>
      </div>

      <div className="turn-table-wrap">
        <table className="turn-table">
          <thead>
            <tr>
              <th style={{ width: 34 }}>#</th>
              <th>Turn / Tool</th>
              <th className="num" style={{ width: 66 }}>
                Tokens
              </th>
              <th className="num" style={{ width: 82 }}>
                Cost
              </th>
              <th className="num" style={{ width: 76 }}>
                Waterfall
              </th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((turn) => {
              const selected = turn.id === selectedTurnId;
              const isBlocked = turn.status === "blocked";
              const isCacheBroken =
                turn.contextDiff.cacheDiagnosis.status === "cache_broken";
              const secretCount = turn.redactions.reduce(
                (sum, r) => sum + r.outboundCount,
                0
              );
              const primaryTool =
                turn.responseToolCalls[0]?.name ??
                turn.requestToolCalls[turn.requestToolCalls.length - 1]?.name;

              const totalRatio = Math.min(
                100,
                Math.max(4, Math.round((turn.latencyMs / maxLatency) * 100))
              );
              const ttftRatio =
                turn.ttftMs && turn.latencyMs > 0
                  ? Math.min(
                      totalRatio,
                      Math.round((turn.ttftMs / maxLatency) * 100)
                    )
                  : Math.round(totalRatio * 0.35);
              const streamRatio = Math.max(0, totalRatio - ttftRatio);

              return (
                <tr
                  key={turn.id}
                  className={`turn-row ${selected ? "selected" : ""} ${
                    isBlocked ? "row-blocked" : ""
                  }`}
                  onClick={() => onSelectTurn(turn.id)}
                >
                  <td className="mono" style={{ color: "var(--ink-muted)" }}>
                    {turn.turnNumber}
                  </td>
                  <td>
                    <div className="turn-primary">
                      <div className="turn-headline">
                        <span className="turn-endpoint">
                          {primaryTool ? primaryTool : turn.endpointLabel}
                        </span>
                        {isBlocked && (
                          <span className="badge badge-crimson">
                            <ShieldBan size={10} />
                            {turn.firewall.rule === "budget_cap"
                              ? "budget"
                              : turn.firewall.rule === "kill_switch"
                                ? "killed"
                                : "loop"}
                          </span>
                        )}
                        {isCacheBroken && !isBlocked && (
                          <span className="badge badge-amber">
                            <AlertTriangle size={10} />
                            cache break
                          </span>
                        )}
                        {secretCount > 0 && (
                          <span className="badge badge-emerald">
                            <Lock size={10} />
                            {secretCount}
                          </span>
                        )}
                        {turn.status === "replayed" && (
                          <span className="badge badge-cyan">
                            <Repeat size={10} />
                            replay
                          </span>
                        )}
                      </div>
                      <div className="turn-subline mono">
                        <span>{turn.model}</span>
                        {isBlocked ? (
                          <span style={{ color: "var(--accent-crimson)" }}>
                            stopped locally
                          </span>
                        ) : turn.contextDiff.cacheDiagnosis.cacheHitRatio > 0 &&
                          !isCacheBroken ? (
                          <span style={{ color: "var(--accent-cyan)" }}>
                            cache{" "}
                            {formatPercent(
                              turn.contextDiff.cacheDiagnosis.cacheHitRatio
                            )}
                          </span>
                        ) : null}
                        {turn.status === "streaming" && (
                          <span style={{ color: "var(--accent-cyan)" }}>
                            streaming
                          </span>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="num mono">
                    {isBlocked
                      ? formatTokens(turn.contextDiff.breakdown.totalTokens)
                      : formatTokens(turn.usage.totalTokens)}
                  </td>
                  <td
                    className="num mono"
                    style={{
                      color: isBlocked
                        ? "var(--accent-crimson)"
                        : turn.status === "replayed"
                          ? "var(--accent-emerald)"
                          : "var(--ink-primary)"
                    }}
                  >
                    {formatUsd(turn.cost.totalUsd)}
                  </td>
                  <td className="num">
                    <div className="waterfall-cell">
                      <span className="mono" style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
                        {formatMs(turn.latencyMs)}
                      </span>
                      <div className="waterfall-track">
                        {isBlocked ? (
                          <div className="waterfall-blocked" />
                        ) : (
                          <>
                            <div
                              className="waterfall-ttft"
                              style={{ width: `${ttftRatio}%` }}
                            />
                            <div
                              className="waterfall-stream"
                              style={{ width: `${streamRatio}%` }}
                            />
                          </>
                        )}
                      </div>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
};
