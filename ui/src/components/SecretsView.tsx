import React, { useState } from "react";
import { Lock, Plus, ShieldCheck } from "lucide-react";
import type { ArmedSecretSummary, FirewallConfig, TurnRecord } from "../types";

interface SecretsViewProps {
  turn: TurnRecord;
  armedSecrets: ArmedSecretSummary[];
  config: FirewallConfig;
  onUpdateConfig: (patch: Partial<FirewallConfig>) => void;
  onAddSecret: (label: string, value: string) => Promise<void>;
}

export const SecretsView: React.FC<SecretsViewProps> = ({
  turn,
  armedSecrets,
  config,
  onUpdateConfig,
  onAddSecret
}) => {
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    setSaving(true);
    try {
      await onAddSecret(label.trim() || "CUSTOM_SECRET", value.trim());
      setLabel("");
      setValue("");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Redaction Controls */}
      <div className="section-block">
        <div className="section-head">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <ShieldCheck size={14} style={{ color: "var(--accent-emerald)" }} />
            Two-way secret vault protection
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 400, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={config.redactEnvSecrets}
                onChange={(e) =>
                  onUpdateConfig({ redactEnvSecrets: e.target.checked })
                }
              />
              .env vault
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 400, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={config.redactPatternSecrets}
                onChange={(e) =>
                  onUpdateConfig({ redactPatternSecrets: e.target.checked })
                }
              />
              Pattern scanner
            </label>
          </div>
        </div>
        <div className="section-content" style={{ color: "var(--ink-secondary)", fontSize: 12.5 }}>
          Secrets matched before leaving localhost are replaced with deterministic placeholders. When the upstream model references a placeholder in its streaming response, AgentShunt restores the real value locally so your tools keep running without exposing credentials.
        </div>
      </div>

      {/* Turn-Level Redactions */}
      <div className="section-block">
        <div className="section-head">
          <span>Redacted on Turn #{turn.turnNumber}</span>
          <span className="mono" style={{ fontSize: 12, color: "var(--accent-emerald)" }}>
            {turn.redactions.length} matched
          </span>
        </div>
        <div className="section-content" style={{ padding: 0 }}>
          {turn.redactions.length === 0 ? (
            <div style={{ padding: 12, color: "var(--ink-secondary)" }}>
              No sensitive values detected in this turn.
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Secret</th>
                  <th>Placeholder sent upstream</th>
                  <th>Masked value</th>
                  <th>Outbound</th>
                  <th>Restored in stream</th>
                </tr>
              </thead>
              <tbody>
                {turn.redactions.map((r) => (
                  <tr key={r.placeholder}>
                    <td>
                      <div style={{ fontWeight: 500 }}>{r.label}</div>
                      <span className="badge badge-neutral">{r.source}</span>
                    </td>
                    <td className="mono" style={{ color: "var(--accent-cyan)" }}>
                      {r.placeholder}
                    </td>
                    <td className="mono" style={{ color: "var(--ink-secondary)" }}>
                      {r.maskedPreview}
                    </td>
                    <td className="mono">
                      <span className="badge badge-emerald">
                        <Lock size={10} />
                        {r.outboundCount}x scrubbed
                      </span>
                    </td>
                    <td className="mono">
                      {r.inboundRestoredCount > 0 ? (
                        <span className="badge badge-cyan">
                          {r.inboundRestoredCount}x restored
                        </span>
                      ) : (
                        <span style={{ color: "var(--ink-muted)" }}>0</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Armed Vault Inventory & Add Custom Secret */}
      <div className="section-block">
        <div className="section-head">
          <span>Armed vault entries ({armedSecrets.length})</span>
        </div>
        <div className="section-content" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <form className="inline-form" onSubmit={(e) => void handleSubmit(e)}>
            <input
              type="text"
              className="text-input mono"
              placeholder="Label (PROD_TOKEN)"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              style={{ width: 192 }}
            />
            <input
              type="password"
              className="text-input mono"
              placeholder="Secret value to scrub before leaving localhost"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              style={{ flex: 1, minWidth: 200 }}
            />
            <button type="submit" className="btn btn-primary" disabled={saving || !value.trim()}>
              <Plus size={13} />
              Arm secret
            </button>
          </form>

          {armedSecrets.length > 0 && (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Label</th>
                  <th>Source</th>
                  <th>Placeholder</th>
                  <th>Masked</th>
                  <th>Scrubbed / Restored</th>
                </tr>
              </thead>
              <tbody>
                {armedSecrets.map((s) => (
                  <tr key={s.id}>
                    <td className="mono">{s.label}</td>
                    <td>
                      <span className="badge badge-neutral">{s.source}</span>
                    </td>
                    <td className="mono" style={{ color: "var(--accent-cyan)" }}>
                      {s.placeholder}
                    </td>
                    <td className="mono" style={{ color: "var(--ink-secondary)" }}>
                      {s.maskedPreview}
                    </td>
                    <td className="mono">
                      {s.totalRedactions} / {s.totalRestorations}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
