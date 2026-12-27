import React, { useCallback, useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { FirewallBanner } from "./components/FirewallBanner";
import { StatusBar } from "./components/StatusBar";
import { TopBar } from "./components/TopBar";
import {
  TurnInspector,
  type InspectorTab
} from "./components/TurnInspector";
import { TurnList, type TurnFilterMode } from "./components/TurnList";
import type {
  FirewallConfig,
  PendingTurn,
  ShuntStateSnapshot,
  TurnRecord
} from "./types";

const EMPTY_SNAPSHOT: ShuntStateSnapshot = {
  sessionId: "",
  proxyPort: 4040,
  proxyHost: "127.0.0.1",
  upstreams: {
    anthropic: "https://api.anthropic.com",
    openai: "https://api.openai.com",
    gemini: "https://generativelanguage.googleapis.com"
  },
  config: {
    budgetCapUsd: null,
    loopMaxRepeats: 3,
    loopWindowSize: 8,
    killSwitchActive: false,
    breakNextTurn: false,
    redactEnvSecrets: true,
    redactPatternSecrets: true,
    replayMode: false,
    replaySessionId: null
  },
  totals: {
    turnCount: 0,
    completedCount: 0,
    blockedCount: 0,
    replayedCount: 0,
    totalUsd: 0,
    savedByCacheUsd: 0,
    estimatedSavedByBlocksUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    cacheHitRatio: 0,
    totalRedactions: 0,
    totalRestorations: 0
  },
  armedSecrets: [],
  pendingTurns: [],
  sessions: [],
  turns: []
};

export const App: React.FC = () => {
  const [snapshot, setSnapshot] = useState<ShuntStateSnapshot>(EMPTY_SNAPSHOT);
  const [connected, setConnected] = useState(false);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<TurnFilterMode>("all");
  const [leftWidthPct, setLeftWidthPct] = useState(42);
  const [demoLoading, setDemoLoading] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef(false);

  const refreshState = useCallback(async () => {
    try {
      const res = await fetch("/__shunt/api/state");
      if (!res.ok) return;
      const data = (await res.json()) as ShuntStateSnapshot;
      setSnapshot(data);
    } catch {
      // EventSource reconnect handles recovery
    }
  }, []);

  // Subscribe to live server SSE stream
  useEffect(() => {
    const es = new EventSource("/__shunt/events");

    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);

    const handleSnapshot = (evt: MessageEvent<string>) => {
      const data = JSON.parse(evt.data) as ShuntStateSnapshot;
      setSnapshot(data);
      setConnected(true);
    };

    const handleTurnEvent = (evt: MessageEvent<string>) => {
      const incoming = JSON.parse(evt.data) as TurnRecord;
      setSnapshot((prev) => {
        if (prev.sessionId && incoming.sessionId !== prev.sessionId) {
          return prev;
        }
        const exists = prev.turns.some((t) => t.id === incoming.id);
        const turns = exists
          ? prev.turns.map((t) => (t.id === incoming.id ? incoming : t))
          : [...prev.turns, incoming];
        return { ...prev, turns };
      });
      setSelectedTurnId((prevSel) => prevSel ?? incoming.id);
      if (evt.type === "turn_completed") {
        void refreshState();
      }
    };

    const handlePendingAdded = (evt: MessageEvent<string>) => {
      const pending = JSON.parse(evt.data) as PendingTurn;
      setSnapshot((prev) => ({
        ...prev,
        pendingTurns: [...prev.pendingTurns, pending]
      }));
    };

    const handlePendingResolved = (evt: MessageEvent<string>) => {
      const { id } = JSON.parse(evt.data) as { id: string };
      setSnapshot((prev) => ({
        ...prev,
        pendingTurns: prev.pendingTurns.filter((p) => p.id !== id)
      }));
      void refreshState();
    };

    const handleConfigUpdated = (evt: MessageEvent<string>) => {
      const cfg = JSON.parse(evt.data) as FirewallConfig;
      setSnapshot((prev) => ({ ...prev, config: cfg }));
    };

    es.addEventListener("snapshot", handleSnapshot);
    es.addEventListener("session_changed", handleSnapshot);
    es.addEventListener("turn_started", handleTurnEvent);
    es.addEventListener("turn_updated", handleTurnEvent);
    es.addEventListener("turn_completed", handleTurnEvent);
    es.addEventListener("pending_added", handlePendingAdded);
    es.addEventListener("pending_resolved", handlePendingResolved);
    es.addEventListener("config_updated", handleConfigUpdated);

    return () => {
      es.close();
    };
  }, [refreshState]);

  // Keep a valid selected turn when turns arrive or session switches
  useEffect(() => {
    if (snapshot.turns.length === 0) {
      setSelectedTurnId(null);
      return;
    }
    const stillPresent = snapshot.turns.some((t) => t.id === selectedTurnId);
    if (!stillPresent) {
      setSelectedTurnId(snapshot.turns[snapshot.turns.length - 1]!.id);
    }
  }, [snapshot.turns, selectedTurnId]);

  // Split pane horizontal drag
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      const pct = (e.clientX / window.innerWidth) * 100;
      setLeftWidthPct(Math.max(26, Math.min(64, pct)));
    };
    const onUp = () => {
      draggingRef.current = false;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  // DevTools keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (e.key === "Escape") {
          (e.target as HTMLElement).blur();
        }
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (e.key === "1") setActiveTab("overview");
      if (e.key === "2") setActiveTab("diff");
      if (e.key === "3") setActiveTab("secrets");
      if (e.key === "4") setActiveTab("messages");
      if (e.key === "5") setActiveTab("raw");

      if (
        (e.key === "j" || e.key === "ArrowDown" || e.key === "k" || e.key === "ArrowUp") &&
        snapshot.turns.length > 0
      ) {
        e.preventDefault();
        const idx = snapshot.turns.findIndex((t) => t.id === selectedTurnId);
        const dir = e.key === "j" || e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          idx < 0
            ? 0
            : Math.max(0, Math.min(snapshot.turns.length - 1, idx + dir));
        const target = snapshot.turns[nextIdx];
        if (target) setSelectedTurnId(target.id);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [snapshot.turns, selectedTurnId]);

  const updateConfig = async (patch: Partial<FirewallConfig>) => {
    await fetch("/__shunt/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch)
    });
  };

  const selectSession = async (sessionId: string) => {
    await fetch("/__shunt/api/sessions/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId })
    });
  };

  const createNewSession = async () => {
    await fetch("/__shunt/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
  };

  const clearSession = async () => {
    await fetch("/__shunt/api/sessions/clear", { method: "POST" });
  };

  const resolvePending = async (id: string, approved: boolean) => {
    await fetch("/__shunt/api/pending/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, approved })
    });
  };

  const addSecret = async (label: string, value: string) => {
    await fetch("/__shunt/api/vault/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label, value })
    });
  };

  const triggerDemo = async () => {
    setDemoLoading(true);
    try {
      await fetch("/__shunt/api/demo/run", { method: "POST" });
    } finally {
      setTimeout(() => setDemoLoading(false), 2600);
    }
  };

  const selectedTurn =
    snapshot.turns.find((t) => t.id === selectedTurnId) ?? null;

  const proxyBase = `http://${snapshot.proxyHost}:${snapshot.proxyPort}`;

  return (
    <div className="workbench">
      <TopBar
        sessions={snapshot.sessions}
        activeSessionId={snapshot.sessionId}
        totalUsd={snapshot.totals.totalUsd}
        config={snapshot.config}
        demoLoading={demoLoading}
        onSelectSession={(id) => void selectSession(id)}
        onNewSession={() => void createNewSession()}
        onClearSession={() => void clearSession()}
        onUpdateConfig={(patch) => void updateConfig(patch)}
        onRunDemo={() => void triggerDemo()}
      />

      <FirewallBanner
        pendingTurns={snapshot.pendingTurns}
        onResolve={(id, approved) => void resolvePending(id, approved)}
      />

      {snapshot.turns.length === 0 ? (
        <main className="empty-state">
          <div className="empty-card">
            <h1 className="empty-title">Listening for agent traffic on {proxyBase}</h1>
            <p className="empty-desc">
              Wrap any CLI coding agent or point your OpenAI, Anthropic, or Gemini SDK at the local proxy to inspect turns, prompt cache breaks, two-way secret redaction, and runaway loop protection.
            </p>
            <div className="cmd-snippet">
              {[
                "npx agentshunt -- claude",
                "npx agentshunt -- codex",
                "",
                `export ANTHROPIC_BASE_URL="${proxyBase}/anthropic"`,
                `export OPENAI_BASE_URL="${proxyBase}/openai/v1"`,
                `export GEMINI_BASE_URL="${proxyBase}/gemini"`
              ].join("\n")}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={demoLoading}
                onClick={() => void triggerDemo()}
              >
                <Play size={13} />
                {demoLoading ? "Streaming demo..." : "Run 7-turn live demo"}
              </button>
              <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                Zero API credits needed. Streams real SSE traffic through localhost.
              </span>
            </div>
          </div>
        </main>
      ) : (
        <main className="split-main">
          <section
            className="left-pane"
            style={{ width: `${leftWidthPct}%` }}
            aria-label="Turn waterfall"
          >
            <TurnList
              turns={snapshot.turns}
              selectedTurnId={selectedTurnId}
              searchQuery={searchQuery}
              filterMode={filterMode}
              searchInputRef={searchInputRef}
              onSelectTurn={(id) => setSelectedTurnId(id)}
              onSearchChange={setSearchQuery}
              onFilterModeChange={setFilterMode}
            />
          </section>

          <div
            className="resize-handle"
            role="separator"
            aria-orientation="vertical"
            onMouseDown={() => {
              draggingRef.current = true;
            }}
          />

          <section className="right-pane" aria-label="Turn inspector">
            {selectedTurn ? (
              <TurnInspector
                turn={selectedTurn}
                activeTab={activeTab}
                armedSecrets={snapshot.armedSecrets}
                config={snapshot.config}
                onTabChange={setActiveTab}
                onUpdateConfig={(patch) => void updateConfig(patch)}
                onAddSecret={addSecret}
              />
            ) : (
              <div className="empty-state">
                <span style={{ color: "var(--ink-secondary)" }}>
                  Select a turn from the waterfall to inspect its context diff, cache prefix, and secrets vault.
                </span>
              </div>
            )}
          </section>
        </main>
      )}

      <StatusBar snapshot={snapshot} connected={connected} />
    </div>
  );
};
