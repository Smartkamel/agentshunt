import React, { useState } from "react";
import {
  PauseCircle,
  Play,
  Plus,
  Repeat,
  ShieldAlert,
  Trash2
} from "lucide-react";
import type { FirewallConfig, SessionSummary } from "../types";
import { formatUsd } from "../utils/format";

interface TopBarProps {
  sessions: SessionSummary[];
  activeSessionId: string;
  totalUsd: number;
  config: FirewallConfig;
  demoLoading: boolean;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onClearSession: () => void;
  onUpdateConfig: (patch: Partial<FirewallConfig>) => void;
  onRunDemo: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  sessions,
  activeSessionId,
  totalUsd,
  config,
  demoLoading,
  onSelectSession,
  onNewSession,
  onClearSession,
  onUpdateConfig,
  onRunDemo
}) => {
  const [editingBudget, setEditingBudget] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState(
    config.budgetCapUsd !== null ? String(config.budgetCapUsd) : ""
  );

  const ratio =
    config.budgetCapUsd && config.budgetCapUsd > 0
      ? Math.min(1, totalUsd / config.budgetCapUsd)
      : 0;
  const overBudget =
    config.budgetCapUsd !== null && totalUsd >= config.budgetCapUsd;

  const commitBudget = () => {
    setEditingBudget(false);
    const trimmed = budgetDraft.trim();
    if (!trimmed) {
      onUpdateConfig({ budgetCapUsd: null });
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) {
      onUpdateConfig({ budgetCapUsd: parsed });
    }
  };

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M1.5 8H4.5L6 4L8.2 12L10.3 6.2L11.5 8H14.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="brand-name">AgentShunt</span>
        </div>

        <select
          className="session-select"
          aria-label="Select session"
          value={activeSessionId}
          onChange={(e) => onSelectSession(e.target.value)}
        >
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label} ({s.turnCount})
            </option>
          ))}
        </select>

        <button
          type="button"
          className="btn btn-ghost"
          title="Start a fresh session"
          onClick={onNewSession}
        >
          <Plus size={13} />
          New
        </button>

        <button
          type="button"
          className="btn btn-ghost"
          title="Clear turns in current session"
          onClick={onClearSession}
        >
          <Trash2 size={13} />
        </button>

        <button
          type="button"
          className="btn btn-primary"
          disabled={demoLoading}
          onClick={onRunDemo}
          title="Stream a realistic 7-turn demo session through the local proxy"
        >
          <Play size={12} />
          {demoLoading ? "Streaming..." : "Run live demo"}
        </button>
      </div>

      <div className="topbar-right">
        <div className={`budget-meter ${overBudget ? "over-budget" : ""}`}>
          <div className="budget-values mono">
            <span className="budget-spent">{formatUsd(totalUsd)}</span>
            <span className="budget-sep">/</span>
            {editingBudget ? (
              <input
                type="text"
                className="budget-input"
                autoFocus
                placeholder="none"
                value={budgetDraft}
                onChange={(e) => setBudgetDraft(e.target.value)}
                onBlur={commitBudget}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitBudget();
                  if (e.key === "Escape") setEditingBudget(false);
                }}
              />
            ) : (
              <button
                type="button"
                className="budget-cap-btn"
                title="Click to edit hard session budget cap in USD"
                onClick={() => {
                  setBudgetDraft(
                    config.budgetCapUsd !== null ? String(config.budgetCapUsd) : ""
                  );
                  setEditingBudget(true);
                }}
              >
                {config.budgetCapUsd !== null
                  ? formatUsd(config.budgetCapUsd)
                  : "no cap"}
              </button>
            )}
          </div>
          {config.budgetCapUsd !== null && (
            <div className="budget-bar-track" aria-hidden="true">
              <div
                className={`budget-bar-fill ${
                  ratio >= 0.95 ? "danger" : ratio >= 0.7 ? "warn" : ""
                }`}
                style={{ width: `${Math.max(4, Math.round(ratio * 100))}%` }}
              />
            </div>
          )}
        </div>

        <button
          type="button"
          className={`btn ${config.breakNextTurn ? "btn-amber-active" : ""}`}
          title="Hold the next outgoing LLM call for live inspection before forwarding"
          onClick={() =>
            onUpdateConfig({ breakNextTurn: !config.breakNextTurn })
          }
        >
          <PauseCircle size={13} />
          {config.breakNextTurn ? "Breakpoint armed" : "Break next"}
        </button>

        <button
          type="button"
          className={`btn ${config.replayMode ? "btn-emerald-active" : ""}`}
          title="Serve recorded responses locally in milliseconds at $0.00 cost"
          onClick={() => onUpdateConfig({ replayMode: !config.replayMode })}
        >
          <Repeat size={13} />
          {config.replayMode ? "Replay on" : "Replay"}
        </button>

        <button
          type="button"
          className={`btn ${config.killSwitchActive ? "btn-crimson-active" : ""}`}
          title="Immediately block all outgoing agent traffic"
          onClick={() =>
            onUpdateConfig({ killSwitchActive: !config.killSwitchActive })
          }
        >
          <ShieldAlert size={13} />
          {config.killSwitchActive ? "Breaker tripped" : "Kill switch"}
        </button>
      </div>
    </header>
  );
};
