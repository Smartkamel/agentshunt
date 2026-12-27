import { describe, expect, test } from "bun:test";
import { parseDotEnv, SecretVault } from "../src/vault.js";
import type { RedactionEvent } from "../src/types.js";

describe("SecretVault", () => {
  test("parses .env files with quotes, exports, and comments", () => {
    const sample = [
      "# App config",
      "NODE_ENV=development",
      "PORT=3000",
      'STRIPE_SECRET_KEY="sk_live_testvalue1234567890abcd"',
      "export DATABASE_URL='postgres://admin:supersecret@db.internal:5432/app'",
      "INTERNAL_TOKEN=tok_abc9876543210xyz # inline comment"
    ].join("\n");

    const parsed = parseDotEnv(sample);
    expect(parsed).toEqual([
      { key: "NODE_ENV", value: "development" },
      { key: "PORT", value: "3000" },
      { key: "STRIPE_SECRET_KEY", value: "sk_live_testvalue1234567890abcd" },
      { key: "DATABASE_URL", value: "postgres://admin:supersecret@db.internal:5432/app" },
      { key: "INTERNAL_TOKEN", value: "tok_abc9876543210xyz" }
    ]);
  });

  test("redacts env and pattern secrets deterministically across turns", () => {
    const vault = new SecretVault();
    const customSecret = "my_private_webhook_signing_secret_98123";
    vault.registerSecret(customSecret, "ENV", "WEBHOOK_SECRET", "env");

    const fakeAws = ["AKIA", "IOSFODNN7TEST999"].join("");
    const fakeStripe = ["sk", "live", "99887766554433221100aabb"].join("_");

    const payload = {
      messages: [
        {
          role: "user",
          content: `Use AWS=${fakeAws}, Stripe=${fakeStripe}, and custom=${customSecret}`
        }
      ]
    };

    const { sanitized, redactions } = vault.redactJsonValue(payload, {
      redactEnv: true,
      redactPatterns: true
    });

    const wireText = JSON.stringify(sanitized);
    expect(wireText).not.toContain(fakeAws);
    expect(wireText).not.toContain(fakeStripe);
    expect(wireText).not.toContain(customSecret);
    expect(redactions.length).toBe(3);

    // Deterministic across second turn
    const second = vault.redactJsonValue(payload, {
      redactEnv: true,
      redactPatterns: true
    });
    expect(JSON.stringify(second.sanitized)).toBe(wireText);
  });

  test("restores placeholders split across arbitrary plain stream chunks", () => {
    const vault = new SecretVault();
    const secret = "super_secret_database_pass_42";
    const entry = vault.registerSecret(secret, "ENV", "DB_PASS", "env");

    const turnMap = new Map<string, RedactionEvent>();
    const unredactor = vault.createPlainStreamUnredactor(turnMap);

    const fullWire = `Run psql with password=${entry.placeholder} now!`;
    let reconstructed = "";
    // Push 2 characters at a time to stress boundary holdback
    for (let i = 0; i < fullWire.length; i += 2) {
      reconstructed += unredactor.push(fullWire.slice(i, i + 2));
    }
    reconstructed += unredactor.flush();

    expect(reconstructed).toBe(`Run psql with password=${secret} now!`);
    expect(turnMap.get(entry.placeholder)?.inboundRestoredCount).toBe(1);
  });

  test("restores placeholder split across 4 consecutive Anthropic SSE delta events", () => {
    const vault = new SecretVault();
    const fakeStripe = ["sk", "live", "splitChunkTest9988776655"].join("_");
    const entry = vault.registerSecret(fakeStripe, "STRIPE", "Stripe Secret Key", "pattern");
    const p = entry.placeholder; // e.g. __SHUNT_SECRET_STRIPE_01__

    const parts = [
      p.slice(0, 6),
      p.slice(6, 14),
      p.slice(14, 21),
      p.slice(21)
    ];

    const sseEvents = [
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Key is " + parts[0] } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: parts[1] } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: parts[2] } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: parts[3] + "!" } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
    ];

    const turnMap = new Map<string, RedactionEvent>();
    const unredactor = vault.createSseStreamUnredactor(turnMap);

    let wireOut = "";
    for (const evt of sseEvents) {
      wireOut += unredactor.push(evt);
    }
    wireOut += unredactor.flush();

    // Parse every emitted SSE data block and concatenate restored text deltas
    let combinedText = "";
    for (const block of wireOut.split("\n\n").filter((b) => b.trim().length > 0)) {
      const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
      expect(dataLine).toBeDefined();
      const parsed = JSON.parse(dataLine!.slice(5).trim()) as Record<string, unknown>;
      const delta = parsed["delta"] as Record<string, unknown> | undefined;
      if (typeof delta?.["text"] === "string") {
        combinedText += delta["text"];
      }
    }

    expect(combinedText).toBe(`Key is ${fakeStripe}!`);
    expect(turnMap.get(entry.placeholder)?.inboundRestoredCount).toBe(1);
  });
});
