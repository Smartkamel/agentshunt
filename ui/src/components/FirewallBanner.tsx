import React, { useState } from "react";
import { Check, ChevronDown, ChevronRight, PauseCircle, X } from "lucide-react";
import type { PendingTurn } from "../types";
import { formatTokens } from "../utils/format";

interface FirewallBannerProps {
  pendingTurns: PendingTurn[];
  onResolve: (id: string, approved: boolean) => void;
}

export const FirewallBanner: React.FC<FirewallBannerProps> = ({
  pendingTurns,
  onResolve
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (pendingTurns.length === 0) return null;

  return (
    <div className="pending-banner" role="region" aria-label="Held turns">
      {pendingTurns.map((pending) => {
        const isExpanded = expandedId === pending.id;
        return (
          <div key={pending.id} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="pending-banner-row">
              <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <span className="pending-title">
                  <PauseCircle size={15} />
                  Held Turn #{pending.turnNumber} before upstream call
                </span>
                <div className="pending-meta mono">
                  <span>{pending.model}</span>
                  <span>{pending.path}</span>
                  <span>~{formatTokens(pending.estimatedInputTokens)} input tok</span>
                  {pending.redactionCount > 0 && (
                    <span className="badge badge-emerald">
                      {pending.redactionCount} secrets scrubbed
                    </span>
                  )}
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setExpandedId(isExpanded ? null : pending.id)}
                >
                  {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  Payload
                </button>
                <button
                  type="button"
                  className="btn btn-crimson-active"
                  onClick={() => onResolve(pending.id, false)}
                >
                  <X size={13} />
                  Block turn
                </button>
                <button
                  type="button"
                  className="btn btn-emerald-active"
                  onClick={() => onResolve(pending.id, true)}
                >
                  <Check size={13} />
                  Forward turn
                </button>
              </div>
            </div>

            {pending.requestPreview && (
              <div className="pending-preview">{pending.requestPreview}</div>
            )}

            {isExpanded && (
              <pre className="code-pre">
                {JSON.stringify(pending.requestBodySanitized, null, 2)}
              </pre>
            )}
          </div>
        );
      })}
    </div>
  );
};
