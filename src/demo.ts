import http from "node:http";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeSseEvent(
  res: http.ServerResponse,
  eventName: string,
  payload: Record<string, unknown>
): void {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

interface MockTurnPlan {
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
  thinking?: string;
  textChunks: string[];
  toolCall?: { id: string; name: string; input: Record<string, unknown> };
  stopReason: string;
}

/**
 * Starts a local mock Anthropic-compatible SSE upstream and drives a realistic
 * 7-turn coding agent session through the live AgentShunt proxy.
 */
export async function runDemoScenario(
  proxyBaseUrl: string,
  options?: { fast?: boolean }
): Promise<{ turnsSent: number; blockedTurns: number }> {
  const stepDelay = options?.fast ? 20 : 320;
  const chunkDelay = options?.fast ? 5 : 40;

  let turnCounter = 0;

  const mockUpstream = http.createServer((req, res) => {
    const bodyChunks: Buffer[] = [];
    req.on("data", (c: Buffer) => bodyChunks.push(c));
    req.on("end", async () => {
      turnCounter += 1;
      const bodyStr = Buffer.concat(bodyChunks).toString("utf8");

      // Capture any placeholder seen on the wire so Turn 3 proves two-way streaming un-redaction
      const placeholderMatch = /__SHUNT_SECRET_[A-Z0-9]+_\d{2,}__/g;
      const seenPlaceholders = Array.from(new Set(bodyStr.match(placeholderMatch) ?? []));
      const firstPlaceholder = seenPlaceholders[0] ?? "__SHUNT_SECRET_STRIPE_01__";
      const splitPoint = Math.floor(firstPlaceholder.length / 2);

      const plans: Record<number, MockTurnPlan> = {
        1: {
          usage: {
            input_tokens: 680,
            output_tokens: 210,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 3420
          },
          thinking: "Need to inspect billing webhook signature verification before patching retries.",
          textChunks: [
            "I will inspect ",
            "`src/billing/webhook.ts` ",
            "to trace why idempotency keys are regenerating on retry."
          ],
          toolCall: {
            id: "toolu_01read",
            name: "read_file",
            input: { path: "src/billing/webhook.ts" }
          },
          stopReason: "tool_use"
        },
        2: {
          usage: {
            input_tokens: 410,
            output_tokens: 185,
            cache_read_input_tokens: 3980,
            cache_creation_input_tokens: 0
          },
          textChunks: [
            "Found the webhook handler. ",
            "Running the targeted billing test suite to reproduce the failing assertion."
          ],
          toolCall: {
            id: "toolu_02test",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts" }
          },
          stopReason: "tool_use"
        },
        3: {
          usage: {
            input_tokens: 520,
            output_tokens: 240,
            cache_read_input_tokens: 4610,
            cache_creation_input_tokens: 0
          },
          // Intentionally split placeholder across two SSE chunks to exercise boundary-aware restoration!
          textChunks: [
            "I see `.env` defines the webhook credential as `",
            firstPlaceholder.slice(0, splitPoint),
            firstPlaceholder.slice(splitPoint),
            "`. I will load it from `process.env` instead of hardcoding it in the test fixture."
          ],
          toolCall: {
            id: "toolu_03edit",
            name: "edit_file",
            input: {
              path: "src/billing/webhook.ts",
              summary: "Preserve deterministic idempotency header on retry"
            }
          },
          stopReason: "tool_use"
        },
        4: {
          // Prompt cache was busted by mutated system[0] timestamp + huge lockfile tool output!
          usage: {
            input_tokens: 18420,
            output_tokens: 290,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0
          },
          thinking: "Context grew dramatically after lockfile dump; running billing tests again.",
          textChunks: [
            "Finished reviewing dependencies. ",
            "Re-running `tests/billing.spec.ts` to verify the webhook retry fix."
          ],
          toolCall: {
            id: "toolu_04retry",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts", verbose: true }
          },
          stopReason: "tool_use"
        },
        5: {
          usage: {
            input_tokens: 390,
            output_tokens: 160,
            cache_read_input_tokens: 18420,
            cache_creation_input_tokens: 0
          },
          textChunks: [
            "The assertion still timed out on the local socket. ",
            "Retrying `run_tests` with identical flags to check for flakiness."
          ],
          toolCall: {
            id: "toolu_05retry",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts", verbose: true }
          },
          stopReason: "tool_use"
        },
        6: {
          usage: {
            input_tokens: 410,
            output_tokens: 145,
            cache_read_input_tokens: 18980,
            cache_creation_input_tokens: 0
          },
          textChunks: [
            "Still failing with ECONNREFUSED. ",
            "Running `run_tests` one more time."
          ],
          toolCall: {
            id: "toolu_06retry",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts", verbose: true }
          },
          stopReason: "tool_use"
        }
      };

      const plan = plans[turnCounter] ?? plans[6]!;

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache"
      });

      writeSseEvent(res, "message_start", {
        type: "message_start",
        message: {
          id: `msg_demo_${turnCounter}`,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: plan.usage.input_tokens,
            cache_read_input_tokens: plan.usage.cache_read_input_tokens,
            cache_creation_input_tokens: plan.usage.cache_creation_input_tokens,
            output_tokens: 1
          }
        }
      });

      let blockIdx = 0;

      if (plan.thinking) {
        writeSseEvent(res, "content_block_start", {
          type: "content_block_start",
          index: blockIdx,
          content_block: { type: "thinking", thinking: "" }
        });
        writeSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: blockIdx,
          delta: { type: "thinking_delta", thinking: plan.thinking }
        });
        writeSseEvent(res, "content_block_stop", {
          type: "content_block_stop",
          index: blockIdx
        });
        blockIdx += 1;
      }

      writeSseEvent(res, "content_block_start", {
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "text", text: "" }
      });

      for (const chunk of plan.textChunks) {
        await sleep(chunkDelay);
        writeSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: blockIdx,
          delta: { type: "text_delta", text: chunk }
        });
      }

      writeSseEvent(res, "content_block_stop", {
        type: "content_block_stop",
        index: blockIdx
      });
      blockIdx += 1;

      if (plan.toolCall) {
        writeSseEvent(res, "content_block_start", {
          type: "content_block_start",
          index: blockIdx,
          content_block: {
            type: "tool_use",
            id: plan.toolCall.id,
            name: plan.toolCall.name,
            input: {}
          }
        });
        const argJson = JSON.stringify(plan.toolCall.input);
        writeSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: blockIdx,
          delta: { type: "input_json_delta", partial_json: argJson }
        });
        writeSseEvent(res, "content_block_stop", {
          type: "content_block_stop",
          index: blockIdx
        });
      }

      writeSseEvent(res, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: plan.stopReason },
        usage: { output_tokens: plan.usage.output_tokens }
      });
      writeSseEvent(res, "message_stop", { type: "message_stop" });
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    mockUpstream.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = mockUpstream.address();
  const mockPort = typeof addr === "object" && addr ? addr.port : 0;
  const mockUpstreamUrl = `http://127.0.0.1:${mockPort}`;

  const baseSystemPrompt = [
    "You are an autonomous TypeScript coding agent working in the payments repository.",
    "Always inspect source files before editing and run unit tests to verify behavior.",
    "Session mode: local-workspace",
    "Workspace root: /srv/payments-api"
  ].join("\n");

  const mutatedSystemPrompt = [
    "You are an autonomous TypeScript coding agent working in the payments repository.",
    "Always inspect source files before editing and run unit tests to verify behavior.",
    "Current wall clock timestamp: 2026-12-27T17:15:04.221Z (injected dynamically)",
    "Session mode: local-workspace",
    "Workspace root: /srv/payments-api"
  ].join("\n");

  const tools = [
    {
      name: "read_file",
      description: "Read a file from the local workspace",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"]
      }
    },
    {
      name: "edit_file",
      description: "Patch a file in place",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" }, summary: { type: "string" } },
        required: ["path"]
      }
    },
    {
      name: "run_tests",
      description: "Execute a test suite and return stdout/stderr",
      input_schema: {
        type: "object",
        properties: { suite: { type: "string" }, verbose: { type: "boolean" } },
        required: ["suite"]
      }
    }
  ];

  // Synthetic lockfile bloat (~52KB -> ~13.7k tokens) for Turn 4 Context Diff demonstration
  const bloatedLockfileSnippet = Array.from({ length: 240 }, (_, i) =>
    `  "node_modules/@pkg/dep-${i}": { "version": "2.${i % 9}.4", "integrity": "sha512-demoHashBlock${i}AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz==" },`
  ).join("\n");

  const messages: Array<Record<string, unknown>> = [
    {
      role: "user",
      content: "Fix duplicate Stripe webhook retries in src/billing/webhook.ts and verify with tests."
    }
  ];

  let turnsSent = 0;
  let blockedTurns = 0;

  const sendTurn = async (systemText: string): Promise<number> => {
    turnsSent += 1;
    const response = await fetch(`${proxyBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "demo-local-key",
        "x-shunt-upstream": mockUpstreamUrl
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        stream: true,
        system: systemText,
        tools,
        messages
      })
    });
    // Consume full stream so proxy completes & logs turn
    await response.text();
    if (response.status === 429 || response.status === 402) {
      blockedTurns += 1;
    }
    return response.status;
  };

  try {
    // Turn 1: Initial discovery
    await sendTurn(baseSystemPrompt);
    await sleep(stepDelay);

    // Turn 2: Clean cache hit with file content tool_result
    messages.push(
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_01read", name: "read_file", input: { path: "src/billing/webhook.ts" } }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_01read",
            content: "export async function handleWebhook(evt: Event) {\n  const idemKey = crypto.randomUUID(); // BUG: regenerated on retry\n  return ledger.record(evt, idemKey);\n}"
          }
        ]
      }
    );
    await sendTurn(baseSystemPrompt);
    await sleep(stepDelay);

    // Turn 3: Accidental .env secrets leak in tool_result -> caught & restored two-way!
    const fakeStripeKey = ["sk", "live", "demo9948127731aBcDeFgH9921"].join("_");
    const fakeAwsKey = ["AKIA", "IOSFODNN7DEMO123"].join("");
    const fakeDbUrl = `postgres://billing_admin:s3cr3tP4ss99@db.internal.local:5432/payments`;

    messages.push(
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_02test", name: "run_tests", input: { suite: "tests/billing.spec.ts" } }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_02test",
            content: [
              "FAIL tests/billing.spec.ts",
              "Loaded local .env dump during crash trace:",
              `STRIPE_SECRET_KEY=${fakeStripeKey}`,
              `AWS_ACCESS_KEY_ID=${fakeAwsKey}`,
              `DATABASE_URL=${fakeDbUrl}`,
              "AssertionError: expected idempotency key to stay stable across retries"
            ].join("\n")
          }
        ]
      }
    );
    await sendTurn(baseSystemPrompt);
    await sleep(stepDelay);

    // Turn 4: Dynamic timestamp mutates system[0] (CACHE BROKEN!) + massive package-lock.json bloat
    messages.push(
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_03edit", name: "edit_file", input: { path: "src/billing/webhook.ts" } }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_03edit",
            content: `Patched src/billing/webhook.ts. Auto-attached workspace snapshot (package-lock.json):\n{\n${bloatedLockfileSnippet}\n}`
          }
        ]
      }
    );
    await sendTurn(mutatedSystemPrompt);
    await sleep(stepDelay);

    // Turn 5: First failing retry of run_tests
    messages.push(
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_04retry",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts", verbose: true }
          }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_04retry",
            content: "Error: connect ECONNREFUSED 127.0.0.1:5432"
          }
        ]
      }
    );
    await sendTurn(mutatedSystemPrompt);
    await sleep(stepDelay);

    // Turn 6: Second identical failing retry
    messages.push(
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_05retry",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts", verbose: true }
          }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_05retry",
            content: "Error: connect ECONNREFUSED 127.0.0.1:5432"
          }
        ]
      }
    );
    await sendTurn(mutatedSystemPrompt);
    await sleep(stepDelay);

    // Turn 7: Third identical retry -> AgentShunt Loop Breaker trips HTTP 429!
    messages.push(
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_06retry",
            name: "run_tests",
            input: { suite: "tests/billing.spec.ts", verbose: true }
          }
        ]
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_06retry",
            content: "Error: connect ECONNREFUSED 127.0.0.1:5432"
          }
        ]
      }
    );
    await sendTurn(mutatedSystemPrompt);

    return { turnsSent, blockedTurns };
  } finally {
    await new Promise<void>((resolve) => {
      mockUpstream.close(() => resolve());
    });
  }
}
