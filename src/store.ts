import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionSummary, TurnRecord } from "./types.js";

export interface SessionData {
  id: string;
  label: string;
  startedAt: number;
  turns: TurnRecord[];
}

export class SessionStore {
  private sessionsDir: string;
  private readonly sessions = new Map<string, SessionData>();
  private activeSessionId: string;
  private persistToDisk: boolean;
  private replayCursor = new Map<string, number>();

  constructor(options?: { dataDir?: string; persist?: boolean; initialLabel?: string }) {
    this.persistToDisk = options?.persist ?? true;
    const preferredBase =
      options?.dataDir ??
      process.env["AGENTSHUNT_HOME"] ??
      path.join(os.homedir(), ".agentshunt");
    this.sessionsDir = path.join(preferredBase, "sessions");
    if (this.persistToDisk) {
      this.ensureWritableSessionsDir();
      if (this.persistToDisk) {
        this.loadExistingSessions();
      }
    }
    const created = this.createSession(options?.initialLabel ?? "Live Session");
    this.activeSessionId = created.id;
  }

  private ensureWritableSessionsDir(): void {
    const candidates = [
      this.sessionsDir,
      path.join(os.tmpdir(), "agentshunt", "sessions")
    ];
    for (const dir of candidates) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        this.sessionsDir = dir;
        return;
      } catch {
        // Try next writable fallback directory
      }
    }
    this.persistToDisk = false;
  }

  getActiveSession(): SessionData {
    return this.sessions.get(this.activeSessionId)!;
  }

  getActiveSessionId(): string {
    return this.activeSessionId;
  }

  createSession(label: string): SessionData {
    const now = Date.now();
    const rand = Math.random().toString(36).slice(2, 6);
    const id = `ses_${now.toString(36)}_${rand}`;
    const session: SessionData = {
      id,
      label,
      startedAt: now,
      turns: []
    };
    this.sessions.set(id, session);
    this.activeSessionId = id;
    this.replayCursor.clear();
    return session;
  }

  selectSession(sessionId: string): SessionData | null {
    const found = this.sessions.get(sessionId);
    if (!found) return null;
    this.activeSessionId = found.id;
    return found;
  }

  getSession(sessionId: string): SessionData | null {
    return this.sessions.get(sessionId) ?? null;
  }

  clearActiveSession(): SessionData {
    const active = this.getActiveSession();
    active.turns = [];
    this.replayCursor.clear();
    if (this.persistToDisk) {
      const filePath = this.getSessionFilePath(active.id);
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore file removal races
        }
      }
    }
    return active;
  }

  addTurn(turn: TurnRecord): void {
    const session = this.sessions.get(turn.sessionId) ?? this.getActiveSession();
    session.turns.push(turn);
  }

  updateTurn(turn: TurnRecord, persistNow = false): void {
    const session = this.sessions.get(turn.sessionId) ?? this.getActiveSession();
    const idx = session.turns.findIndex((t) => t.id === turn.id);
    if (idx >= 0) {
      session.turns[idx] = turn;
    } else {
      session.turns.push(turn);
    }
    if (persistNow && this.persistToDisk) {
      this.appendTurnToDisk(session, turn);
    }
  }

  getLastCompletedTurn(sessionId = this.activeSessionId): TurnRecord | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const t = session.turns[i]!;
      if (t.status === "completed" || t.status === "replayed") {
        return t;
      }
    }
    return null;
  }

  getSessionSpendUsd(sessionId = this.activeSessionId): number {
    const session = this.sessions.get(sessionId);
    if (!session) return 0;
    return session.turns.reduce((sum, t) => sum + t.cost.totalUsd, 0);
  }

  /**
   * Finds a previously recorded completed turn for zero-cost deterministic Replay Mode.
   * First tries exact requestHash match, then falls back to sequential provider+path match.
   */
  findReplayMatch(
    replaySessionId: string | null,
    requestHash: string,
    provider: string,
    endpointLabel: string
  ): TurnRecord | null {
    const targetSession = replaySessionId
      ? this.sessions.get(replaySessionId)
      : this.findBestReplaySourceSession();
    if (!targetSession) return null;

    const candidates = targetSession.turns.filter(
      (t) =>
        t.status === "completed" &&
        ((t.rawSseChunks && t.rawSseChunks.length > 0) ||
          (t.rawResponseBody && t.rawResponseBody.length > 0))
    );
    if (candidates.length === 0) return null;

    // 1. Exact request hash match
    const exact = candidates.find((c) => c.requestHash === requestHash);
    if (exact) return exact;

    // 2. Sequential cursor fallback for same provider & endpoint
    const cursorKey = `${targetSession.id}:${provider}:${endpointLabel}`;
    const matchingEndpoint = candidates.filter(
      (c) => c.provider === provider && c.endpointLabel === endpointLabel
    );
    const pool = matchingEndpoint.length > 0 ? matchingEndpoint : candidates;
    const idx = this.replayCursor.get(cursorKey) ?? 0;
    const chosen = pool[idx % pool.length] ?? null;
    this.replayCursor.set(cursorKey, idx + 1);
    return chosen;
  }

  private findBestReplaySourceSession(): SessionData | null {
    const active = this.getActiveSession();
    if (active.turns.some((t) => t.status === "completed")) {
      return active;
    }
    const ordered = Array.from(this.sessions.values()).sort(
      (a, b) => b.startedAt - a.startedAt
    );
    return ordered.find((s) => s.turns.some((t) => t.status === "completed")) ?? null;
  }

  listSessionSummaries(): SessionSummary[] {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((s) => {
        let totalUsd = 0;
        let savedByCacheUsd = 0;
        let totalTokens = 0;
        let blockedCount = 0;
        let redactedCount = 0;
        let cacheBrokenCount = 0;

        for (const t of s.turns) {
          totalUsd += t.cost.totalUsd;
          savedByCacheUsd += t.cost.savedByCacheUsd;
          totalTokens += t.usage.totalTokens;
          if (t.status === "blocked") blockedCount += 1;
          redactedCount += t.redactions.reduce((acc, r) => acc + r.outboundCount, 0);
          if (t.contextDiff.cacheDiagnosis.status === "cache_broken") {
            cacheBrokenCount += 1;
          }
        }

        return {
          id: s.id,
          startedAt: s.startedAt,
          label: s.label,
          turnCount: s.turns.length,
          totalUsd: Math.round(totalUsd * 1_000_000) / 1_000_000,
          savedByCacheUsd: Math.round(savedByCacheUsd * 1_000_000) / 1_000_000,
          totalTokens,
          blockedCount,
          redactedCount,
          cacheBrokenCount,
          active: s.id === this.activeSessionId
        };
      });
  }

  computeActiveTotals() {
    const session = this.getActiveSession();
    let completedCount = 0;
    let blockedCount = 0;
    let replayedCount = 0;
    let totalUsd = 0;
    let savedByCacheUsd = 0;
    let estimatedSavedByBlocksUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheWriteTokens = 0;
    let totalRedactions = 0;
    let totalRestorations = 0;

    for (const t of session.turns) {
      if (t.status === "completed") completedCount += 1;
      if (t.status === "blocked") {
        blockedCount += 1;
        // Estimate money saved by blocking this turn based on its input context size
        estimatedSavedByBlocksUsd += (t.contextDiff.breakdown.totalTokens / 1_000_000) * 3.0;
      }
      if (t.status === "replayed") replayedCount += 1;
      totalUsd += t.cost.totalUsd;
      savedByCacheUsd += t.cost.savedByCacheUsd;
      totalInputTokens += t.usage.inputTokens;
      totalOutputTokens += t.usage.outputTokens;
      totalCacheReadTokens += t.usage.cacheReadTokens;
      totalCacheWriteTokens += t.usage.cacheWriteTokens;
      for (const r of t.redactions) {
        totalRedactions += r.outboundCount;
        totalRestorations += r.inboundRestoredCount;
      }
    }

    const totalPromptTokens =
      totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens;
    const cacheHitRatio =
      totalPromptTokens > 0
        ? Math.round((totalCacheReadTokens / totalPromptTokens) * 1000) / 1000
        : 0;

    return {
      turnCount: session.turns.length,
      completedCount,
      blockedCount,
      replayedCount,
      totalUsd: Math.round(totalUsd * 1_000_000) / 1_000_000,
      savedByCacheUsd: Math.round(savedByCacheUsd * 1_000_000) / 1_000_000,
      estimatedSavedByBlocksUsd:
        Math.round(estimatedSavedByBlocksUsd * 1_000_000) / 1_000_000,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      cacheHitRatio,
      totalRedactions,
      totalRestorations
    };
  }

  private getSessionFilePath(sessionId: string): string {
    return path.join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  private appendTurnToDisk(session: SessionData, turn: TurnRecord): void {
    const filePath = this.getSessionFilePath(session.id);
    const metaLine =
      !fs.existsSync(filePath)
        ? JSON.stringify({
            _meta: true,
            id: session.id,
            label: session.label,
            startedAt: session.startedAt
          }) + "\n"
        : "";
    try {
      fs.appendFileSync(filePath, metaLine + JSON.stringify(turn) + "\n", "utf8");
    } catch {
      // Non-fatal if disk is read-only
    }
  }

  private loadExistingSessions(): void {
    let files: string[];
    try {
      files = fs
        .readdirSync(this.sessionsDir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .slice(-20);
    } catch {
      return;
    }

    for (const file of files) {
      const fullPath = path.join(this.sessionsDir, file);
      let content: string;
      try {
        content = fs.readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length === 0) continue;

      let id = file.replace(/\.jsonl$/, "");
      let label = id;
      let startedAt = Date.now();
      const turns: TurnRecord[] = [];

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed["_meta"] === true) {
            if (typeof parsed["id"] === "string") id = parsed["id"];
            if (typeof parsed["label"] === "string") label = parsed["label"];
            if (typeof parsed["startedAt"] === "number") startedAt = parsed["startedAt"];
          } else if (typeof parsed["id"] === "string") {
            turns.push(parsed as unknown as TurnRecord);
          }
        } catch {
          // Skip corrupted JSONL line
        }
      }

      if (turns.length > 0) {
        this.sessions.set(id, { id, label, startedAt, turns });
      }
    }
  }
}
