import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { classifyBiorxivGatePapers } from "../../src/biorxiv-gate/classifyBiorxivGate.js";
import { BIORXIV_GATE_SYSTEM_PROMPT } from "../../src/biorxiv-gate/gatePrompt.js";
import type {
  BiorxivGateInput,
  BiorxivGateVerdict,
} from "../../src/biorxiv-gate/types.js";
import { resetRoutingLlmClientCache } from "../../src/routing/routingLlmClient.js";
import { installPipelineTestEnv } from "../helpers/pipelineTestEnv.js";

type GateMockPlan = {
  omitIds?: string[];
  verdict?: "yes" | "no" | "not_sure";
  verdicts?: Record<string, BiorxivGateVerdict>;
  content?: string;
  error?: Error;
  status?: number;
};

function gateInput(id: string): BiorxivGateInput {
  return {
    id,
    title: `Title ${id}`,
    abstract: `Abstract for ${id} with single-cell transcriptomics.`,
  };
}

function chatCompletion(
  content: string,
  completionTokens = 24,
): ChatCompletion {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: 12,
      completion_tokens: completionTokens,
      total_tokens: 36,
    },
  };
}

function gateResponse(
  papers: Array<{ id: string }>,
  plan: GateMockPlan = {},
): Response {
  if (plan.error) throw plan.error;
  if (plan.status) {
    return new Response(
      JSON.stringify({ error: { message: "Provider request failed" } }),
      {
        status: plan.status,
        headers: { "content-type": "application/json" },
      },
    );
  }
  const omit = new Set(plan.omitIds ?? []);
  const verdict = plan.verdict ?? "yes";
  const results = papers
    .filter((item) => !omit.has(item.id))
    .map((item) => ({
      id: item.id,
      verdict: plan.verdicts?.[item.id] ?? verdict,
    }));
  return new Response(
    JSON.stringify(chatCompletion(plan.content ?? JSON.stringify({ results }))),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function createGateMockFetch(plans: GateMockPlan[]): typeof fetch {
  let callIndex = 0;

  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.includes("/chat/completions")) {
      throw new Error(`Unexpected fetch: ${url}`);
    }

    const body =
      typeof init?.body === "string"
        ? init.body
        : init?.body
          ? await new Response(init.body).text()
          : "";
    const request = JSON.parse(body) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    const system =
      request.messages?.find((message) => message.role === "system")?.content ??
      "";
    if (!system.includes(BIORXIV_GATE_SYSTEM_PROMPT.slice(0, 40))) {
      throw new Error("Not a bioRxiv gate completion request");
    }

    const user =
      request.messages?.find((message) => message.role === "user")?.content ??
      "";
    const payloadStart = user.indexOf("{");
    const payload = JSON.parse(user.slice(payloadStart)) as {
      papers: Array<{ id: string }>;
    };
    gateRequestIds.push(payload.papers.map((item) => item.id));
    const plan = plans[callIndex] ?? plans[plans.length - 1] ?? {};
    callIndex += 1;
    return gateResponse(payload.papers, plan);
  };
}

let originalFetch: typeof fetch;
let gateCallCount = 0;
let gateRequestIds: string[][] = [];

function installGateFetch(plans: GateMockPlan[]): void {
  gateCallCount = 0;
  gateRequestIds = [];
  resetRoutingLlmClientCache();
  const baseFetch = createGateMockFetch(plans);
  globalThis.fetch = (async (...args) => {
    gateCallCount += 1;
    return baseFetch(...args);
  }) as typeof fetch;
}

before(() => {
  installPipelineTestEnv();
  process.env.ROUTING_LLM_BASE_URL = "https://integrate.api.nvidia.com/v1";
  process.env.ROUTING_LLM_PROFILE = "nvidia";
  originalFetch = globalThis.fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
});

describe("classifyBiorxivGatePapers", { concurrency: 1 }, () => {
  test("parses yes, no, and not_sure verdicts", async () => {
    installGateFetch([{ verdicts: { a: "yes", b: "no", c: "not_sure" } }]);

    const items = [gateInput("a"), gateInput("b"), gateInput("c")];
    const { verdictById, degradedPaperIds } =
      await classifyBiorxivGatePapers(items);

    assert.equal(verdictById.get("a"), "yes");
    assert.equal(verdictById.get("b"), "no");
    assert.equal(verdictById.get("c"), "not_sure");
    assert.deepEqual(degradedPaperIds, []);
  });

  test("retries missing verdict batch once then succeeds", async () => {
    const items = [
      gateInput("a"),
      gateInput("b"),
      gateInput("c"),
      gateInput("d"),
    ];
    installGateFetch([{ omitIds: ["c"] }, {}]);

    const { verdictById, degradedPaperIds } =
      await classifyBiorxivGatePapers(items);

    assert.equal(gateCallCount, 2);
    assert.equal(verdictById.get("c"), "yes");
    assert.deepEqual(degradedPaperIds, []);
    assert.deepEqual(gateRequestIds, [
      ["a", "b", "c", "d"],
      ["c", "d"],
    ]);
  });

  test("degrades only verdicts still missing after one retry", async () => {
    const missingId = "missing-id";
    const items = [gateInput("a"), gateInput(missingId)];
    installGateFetch([
      { omitIds: [missingId], verdict: "no" },
      { omitIds: [missingId] },
    ]);

    const result = await classifyBiorxivGatePapers(items);

    assert.deepEqual([...result.verdictById], [["a", "no"]]);
    assert.deepEqual(result.degradedPaperIds, [missingId]);
    assert.equal(gateCallCount, 2);
  });

  test("keeps verdicts recovered by a partially successful missing-retry", async () => {
    installGateFetch([
      { omitIds: ["b", "c"] },
      { omitIds: ["c"], verdict: "no" },
    ]);

    const result = await classifyBiorxivGatePapers(
      ["a", "b", "c"].map(gateInput),
    );

    assert.deepEqual(
      [...result.verdictById],
      [
        ["a", "yes"],
        ["b", "no"],
      ],
    );
    assert.deepEqual(result.degradedPaperIds, ["c"]);
    assert.deepEqual(gateRequestIds, [
      ["a", "b", "c"],
      ["b", "c"],
    ]);
  });

  for (const content of ["not json", '{"results":', '{"results":"bad"}']) {
    test(`degrades a single paper for malformed output: ${content}`, async () => {
      installGateFetch([{ content }]);

      const result = await classifyBiorxivGatePapers([gateInput("a")]);

      assert.equal(result.verdictById.size, 0);
      assert.deepEqual(result.degradedPaperIds, ["a"]);
      assert.equal(gateCallCount, 1);
    });
  }

  for (const [label, plan] of [
    // The SDK maps AbortError to APIConnectionTimeoutError; no real timer or network.
    ["timeout", { error: new DOMException("Request timed out", "AbortError") }],
    ["network error", { error: new Error("fetch failed") }],
    ["HTTP failure", { status: 503 }],
  ] as const) {
    test(`degrades request ${label} without splitting`, async (t) => {
      const log = t.mock.method(console, "log", () => {});
      installGateFetch([plan]);

      const result = await classifyBiorxivGatePapers([
        gateInput("a"),
        gateInput("b"),
      ]);

      assert.equal(result.verdictById.size, 0);
      assert.deepEqual(result.degradedPaperIds, ["a", "b"]);
      assert.equal(gateCallCount, 1);
      const messages = log.mock.calls
        .map((call) => String(call.arguments[0]))
        .join("\n");
      assert.match(
        messages,
        /degraded 2 paper\(s\); keeping keyword results.*a, b/,
      );
      if (label === "timeout") assert.match(messages, /Request timed out/);
    });
  }

  test("retains successful split verdicts when a sibling request fails", async () => {
    installGateFetch([
      { content: '{"results":' },
      { verdict: "no" },
      { error: new Error("fetch failed") },
    ]);

    const result = await classifyBiorxivGatePapers([
      gateInput("a"),
      gateInput("b"),
    ]);

    assert.deepEqual([...result.verdictById], [["a", "no"]]);
    assert.deepEqual(result.degradedPaperIds, ["b"]);
    assert.deepEqual(gateRequestIds, [["a", "b"], ["a"], ["b"]]);
  });

  test("continues the sibling split after the first sub-batch fails", async () => {
    installGateFetch([
      { content: "not json" },
      { content: "not json" },
      { verdict: "no" },
    ]);

    const result = await classifyBiorxivGatePapers([
      gateInput("a"),
      gateInput("b"),
    ]);

    assert.deepEqual([...result.verdictById], [["b", "no"]]);
    assert.deepEqual(result.degradedPaperIds, ["a"]);
    assert.equal(gateCallCount, 3);
  });

  test("failed missing-retry degrades only missing ids, preserving context exclusions", async () => {
    installGateFetch([
      { omitIds: ["c"], verdict: "no" },
      { error: new Error("fetch failed") },
    ]);

    const result = await classifyBiorxivGatePapers(
      ["a", "b", "c", "d"].map(gateInput),
    );

    assert.deepEqual(
      [...result.verdictById],
      [
        ["a", "no"],
        ["b", "no"],
        ["d", "no"],
      ],
    );
    assert.deepEqual(result.degradedPaperIds, ["c"]);
    assert.deepEqual(gateRequestIds, [
      ["a", "b", "c", "d"],
      ["c", "d"],
    ]);
  });

  test("missing-retry cannot overwrite or degrade previously classified context", async () => {
    installGateFetch([
      { omitIds: ["c"], verdict: "no" },
      { omitIds: ["d"], verdict: "yes" },
    ]);

    const result = await classifyBiorxivGatePapers(
      ["a", "b", "c", "d"].map(gateInput),
    );

    assert.deepEqual(
      [...result.verdictById],
      [
        ["a", "no"],
        ["b", "no"],
        ["d", "no"],
        ["c", "yes"],
      ],
    );
    assert.deepEqual(result.degradedPaperIds, []);
    assert.equal(gateCallCount, 2);
  });

  test("ignores changed context verdicts from missing-retry", async () => {
    installGateFetch([{ omitIds: ["c"], verdict: "no" }, { verdict: "yes" }]);

    const result = await classifyBiorxivGatePapers(
      ["a", "b", "c", "d"].map(gateInput),
    );

    assert.equal(result.verdictById.get("c"), "yes");
    assert.equal(result.verdictById.get("d"), "no");
    assert.deepEqual(result.degradedPaperIds, []);
    assert.equal(gateCallCount, 2);
  });

  test("split missing-retry stays bounded and preserves context exclusions", async () => {
    installGateFetch([
      { omitIds: ["c"], verdict: "no" },
      { content: "not json" },
      { omitIds: ["c"] },
      { error: new Error("fetch failed") },
    ]);

    const result = await classifyBiorxivGatePapers(
      ["a", "b", "c", "d"].map(gateInput),
    );

    assert.deepEqual(
      [...result.verdictById],
      [
        ["a", "no"],
        ["b", "no"],
        ["d", "no"],
      ],
    );
    assert.deepEqual(result.degradedPaperIds, ["c"]);
    assert.deepEqual(gateRequestIds, [
      ["a", "b", "c", "d"],
      ["c", "d"],
      ["c"],
      ["d"],
    ]);
  });

  test("continues planned batches after an earlier batch fails", async () => {
    const items = Array.from({ length: 41 }, (_, index) =>
      gateInput(`paper-${index}`),
    );
    installGateFetch([{ error: new Error("fetch failed") }, { verdict: "no" }]);

    const result = await classifyBiorxivGatePapers(items);

    assert.equal(gateCallCount, 2);
    assert.deepEqual(result.degradedPaperIds, gateRequestIds[0]);
    assert.deepEqual([...result.verdictById.keys()], gateRequestIds[1]);
    assert.ok(result.verdictById.size > 0);
  });

  test("empty inputs skip config and requests", async () => {
    installGateFetch([]);
    const model = process.env.ROUTING_LLM_MODEL;
    delete process.env.ROUTING_LLM_MODEL;
    try {
      const result = await classifyBiorxivGatePapers([]);
      assert.equal(result.verdictById.size, 0);
      assert.deepEqual(result.degradedPaperIds, []);
      assert.equal(gateCallCount, 0);
    } finally {
      process.env.ROUTING_LLM_MODEL = model;
    }
  });
});
