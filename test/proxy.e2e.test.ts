import http from "node:http";
import { afterEach, describe, expect, test } from "bun:test";
import { runDemoScenario } from "../src/demo.js";
import { AgentShuntServer } from "../src/proxy.js";
import type { ShuntStateSnapshot } from "../src/types.js";

describe("AgentShunt Proxy End-to-End", () => {
  const serversToClose: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const fn = serversToClose.pop()!;
      await fn();
    }
  });

  test("scrubs secrets outbound, restores split placeholders in SSE stream, and replays at $0.00", async () => {
    let upstreamHits = 0;
    let lastUpstreamBody = "";

    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        upstreamHits += 1;
        lastUpstreamBody = Buffer.concat(chunks).toString("utf8");

        const placeholder =
          /__SHUNT_SECRET_[A-Z0-9]+_\d{2,}__/.exec(lastUpstreamBody)?.[0] ?? "";
        const half = Math.floor(placeholder.length / 2);

        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              model: "claude-sonnet-4-6",
              usage: { input_tokens: 1200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 }
            }
          })}\n\n`
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Echoed token: " + placeholder.slice(0, half) }
          })}\n\n`
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: placeholder.slice(half) }
          })}\n\n`
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 40 }
          })}\n\n`
        );
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    serversToClose.push(
      () => new Promise<void>((resolve) => mockUpstream.close(() => resolve()))
    );
    const mockPort = (mockUpstream.address() as { port: number }).port;

    const proxy = new AgentShuntServer({
      port: 0,
      persistSessions: false,
      loadEnv: false,
      upstreams: {
        anthropic: `http://127.0.0.1:${mockPort}`
      }
    });
    const info = await proxy.start();
    serversToClose.push(() => proxy.stop());

    const fakeStripe = ["sk", "live", "e2eSecretValue1234567890"].join("_");
    const requestPayload = {
      model: "claude-sonnet-4-6",
      stream: true,
      system: "You are a helpful coding assistant.",
      messages: [{ role: "user", content: `Verify key ${fakeStripe}` }]
    };

    // Turn 1: live upstream call through proxy
    const res1 = await fetch(`${info.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify(requestPayload)
    });
    const body1 = await res1.text();

    expect(res1.status).toBe(200);
    expect(upstreamHits).toBe(1);
    // Real secret NEVER reached upstream!
    expect(lastUpstreamBody).not.toContain(fakeStripe);
    expect(lastUpstreamBody).toContain("__SHUNT_SECRET_STRIPE_01__");
    // Client stream received the restored secret seamlessly!
    expect(body1).toContain(fakeStripe);

    // Enable Replay Mode via Control API and re-send identical request
    const cfgRes = await fetch(`${info.baseUrl}/__shunt/api/config`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ replayMode: true })
    });
    expect(cfgRes.status).toBe(200);

    const res2 = await fetch(`${info.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify(requestPayload)
    });
    const body2 = await res2.text();

    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-agentshunt-replay")).toBeTruthy();
    // Upstream was NOT hit again!
    expect(upstreamHits).toBe(1);
    expect(body2).toContain(fakeStripe);

    // Inspect state snapshot
    const stateRes = await fetch(`${info.baseUrl}/__shunt/api/state`);
    const snapshot = (await stateRes.json()) as ShuntStateSnapshot;
    expect(snapshot.turns.length).toBe(2);
    expect(snapshot.turns[0]?.redactions[0]?.outboundCount).toBe(1);
    expect(snapshot.turns[0]?.redactions[0]?.inboundRestoredCount).toBe(1);
    expect(snapshot.turns[1]?.status).toBe("replayed");
    expect(snapshot.turns[1]?.cost.totalUsd).toBe(0);
  });

  test("full 7-turn demo scenario detects secrets, cache break, and trips loop breaker", async () => {
    const proxy = new AgentShuntServer({
      port: 0,
      persistSessions: false,
      loadEnv: false,
      firewall: { loopMaxRepeats: 3 }
    });
    const info = await proxy.start();
    serversToClose.push(() => proxy.stop());

    const result = await runDemoScenario(info.baseUrl, { fast: true });
    expect(result.turnsSent).toBe(7);
    expect(result.blockedTurns).toBe(1);

    const snapshot = proxy.getSnapshot();
    expect(snapshot.turns.length).toBe(7);
    // Turn 3 caught 3 secrets and restored the placeholder in stream
    expect(snapshot.turns[2]?.redactions.length).toBe(3);
    expect(
      snapshot.turns[2]?.redactions.some((r) => r.inboundRestoredCount >= 1)
    ).toBe(true);
    // Turn 4 flagged prompt cache break in system[0]
    expect(snapshot.turns[3]?.contextDiff.cacheDiagnosis.status).toBe("cache_broken");
    expect(snapshot.turns[3]?.contextDiff.cacheDiagnosis.breakLocation).toBe("system[0]");
    // Turn 7 blocked by runaway loop breaker
    expect(snapshot.turns[6]?.status).toBe("blocked");
    expect(snapshot.turns[6]?.firewall.rule).toBe("loop_exact");
  });
});
