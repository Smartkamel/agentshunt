import { describe, expect, test } from "bun:test";
import { calculateCost } from "../src/pricing.js";
import {
  ProviderStreamAccumulator,
  resolveRoute,
  type UpstreamConfig
} from "../src/providers.js";

const UPSTREAMS: UpstreamConfig = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com"
};

describe("Providers & Pricing", () => {
  test("resolves prefixed and transparent root routes accurately", () => {
    expect(resolveRoute("/anthropic/v1/messages", {}, UPSTREAMS)).toEqual({
      provider: "anthropic",
      upstreamBaseUrl: "https://api.anthropic.com",
      upstreamPath: "/v1/messages",
      endpointLabel: "/v1/messages"
    });

    expect(
      resolveRoute("/v1/messages", { "anthropic-version": "2023-06-01" }, UPSTREAMS)
        .provider
    ).toBe("anthropic");

    expect(resolveRoute("/v1/chat/completions", {}, UPSTREAMS).provider).toBe("openai");
    expect(resolveRoute("/v1/responses", {}, UPSTREAMS).provider).toBe("openai");
    expect(
      resolveRoute("/v1beta/models/gemini-2.5-pro:streamGenerateContent", {}, UPSTREAMS)
        .provider
    ).toBe("gemini");
  });

  test("parses Anthropic SSE usage, cache tokens, text, and tool calls", () => {
    const acc = new ProviderStreamAccumulator("anthropic", "claude-sonnet-4-6", 100);
    acc.pushChunk(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 10000,
            cache_creation_input_tokens: 0,
            output_tokens: 1
          }
        }
      })}\n\n`
    );
    acc.pushChunk(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Patching file." }
      })}\n\n`
    );
    acc.pushChunk(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "tu_1", name: "edit_file", input: {} }
      })}\n\n`
    );
    acc.pushChunk(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' }
      })}\n\n`
    );
    acc.pushChunk(
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 200 }
      })}\n\n`
    );

    const res = acc.finalize();
    expect(res.responseText).toBe("Patching file.");
    expect(res.toolCalls.length).toBe(1);
    expect(res.toolCalls[0]?.name).toBe("edit_file");
    expect(res.usage.inputTokens).toBe(1000);
    expect(res.usage.cacheReadTokens).toBe(10000);
    expect(res.usage.outputTokens).toBe(200);

    const cost = calculateCost(res.model, res.usage);
    expect(cost.knownPricing).toBe(true);
    // 1k input @ $3/M ($0.003) + 10k cache read @ $0.30/M ($0.003) + 200 output @ $15/M ($0.003) = $0.009
    expect(cost.totalUsd).toBeCloseTo(0.009, 5);
    // Saved: 10k * ($3 - $0.30) / 1M = $0.027
    expect(cost.savedByCacheUsd).toBeCloseTo(0.027, 5);
  });

  test("parses OpenAI Chat Completions SSE with cached_tokens", () => {
    const acc = new ProviderStreamAccumulator("openai", "gpt-5", 100);
    acc.pushChunk(
      `data: ${JSON.stringify({
        model: "gpt-5",
        choices: [{ delta: { content: "Done." }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 5000,
          completion_tokens: 500,
          prompt_tokens_details: { cached_tokens: 4000 }
        }
      })}\n\ndata: [DONE]\n\n`
    );
    const res = acc.finalize();
    expect(res.responseText).toBe("Done.");
    expect(res.usage.cacheReadTokens).toBe(4000);
    expect(res.usage.inputTokens).toBe(1000);
    expect(res.usage.outputTokens).toBe(500);
  });
});
