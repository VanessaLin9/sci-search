import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { applyBiorxivGate } from "../../src/biorxiv-gate/applyBiorxivGate.js";
import { BIORXIV_GATE_SYSTEM_PROMPT } from "../../src/biorxiv-gate/gatePrompt.js";
import { resetRoutingLlmClientCache } from "../../src/routing/routingLlmClient.js";
import type { Paper } from "../../src/types.js";
import { installPipelineTestEnv } from "../helpers/pipelineTestEnv.js";

function paper(id: string): Paper {
  return {
    id,
    title: `Title ${id}`,
    journal: "bioRxiv",
    publishedDate: "2026-06-01",
    url: `https://example.com/${id}`,
    abstract: "single-cell RNA-seq atlas",
    sourceId: "biorxiv",
  };
}

function chatCompletion(content: string): ChatCompletion {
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
    usage: { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 },
  };
}

function gateResponse(
  verdicts: Record<string, "yes" | "no" | "not_sure">,
): Response {
  const results = Object.entries(verdicts).map(([id, verdict]) => ({
    id,
    verdict,
  }));
  return new Response(
    JSON.stringify(chatCompletion(JSON.stringify({ results }))),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

let originalFetch: typeof fetch;

before(() => {
  installPipelineTestEnv();
  process.env.ROUTING_LLM_BASE_URL = "https://integrate.api.nvidia.com/v1";
  process.env.ROUTING_LLM_PROFILE = "nvidia";
  originalFetch = globalThis.fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
});

describe("applyBiorxivGate", { concurrency: 1 }, () => {
  test("keeps only yes verdict papers", async () => {
    resetRoutingLlmClientCache();
    globalThis.fetch = (async (input, init) => {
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
        request.messages?.find((message) => message.role === "system")
          ?.content ?? "";
      assert.ok(system.includes(BIORXIV_GATE_SYSTEM_PROMPT.slice(0, 40)));
      return gateResponse({ a: "yes", b: "no", c: "not_sure" });
    }) as typeof fetch;

    const result = await applyBiorxivGate([paper("a"), paper("b"), paper("c")]);

    assert.equal(result.usedFallback, false);
    assert.deepEqual(
      result.papers.map((entry) => entry.id),
      ["a"],
    );
  });

  test("keeps keyword papers when inner requests time out", async () => {
    resetRoutingLlmClientCache();
    globalThis.fetch = (async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (!url.includes("/chat/completions")) {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      throw new DOMException("Request timed out", "AbortError");
    }) as typeof fetch;

    const papers = [paper("a"), paper("b")];
    const result = await applyBiorxivGate(papers);

    assert.equal(result.usedFallback, false);
    assert.equal(result.fineScreen?.yes, 0);
    assert.deepEqual(
      result.papers.map((entry) => entry.id),
      ["a", "b"],
    );
  });

  test("keeps degraded keyword papers when response JSON is invalid", async () => {
    resetRoutingLlmClientCache();
    globalThis.fetch = (async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (!url.includes("/chat/completions")) {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      return new Response(JSON.stringify(chatCompletion("not json")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const papers = [paper("a")];
    const result = await applyBiorxivGate(papers);

    assert.equal(result.usedFallback, false);
    assert.deepEqual(result.papers, papers);
  });

  test("preserves exclusions when a missing verdict remains missing", async () => {
    resetRoutingLlmClientCache();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? gateResponse({ a: "yes", b: "no", d: "not_sure" })
        : gateResponse({ d: "yes" });
    }) as typeof fetch;
    const papers = [paper("a"), paper("b"), paper("c"), paper("d")];

    const result = await applyBiorxivGate(papers);

    assert.equal(calls, 2);
    assert.equal(result.usedFallback, false);
    assert.deepEqual(result.papers, [papers[0], papers[2]]);
    assert.deepEqual(result.fineScreen, {
      candidates: 4,
      passed: 2,
      yes: 1,
      no: 1,
      notSure: 1,
    });
  });

  test("keeps recovered missing-retry exclusions alongside degraded papers", async () => {
    resetRoutingLlmClientCache();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? gateResponse({ a: "yes" })
        : gateResponse({ b: "no" });
    }) as typeof fetch;
    const papers = [paper("a"), paper("b"), paper("c")];

    const result = await applyBiorxivGate(papers);

    assert.equal(calls, 2);
    assert.equal(result.usedFallback, false);
    assert.deepEqual(result.papers, [papers[0], papers[2]]);
  });

  test("failed missing-retry preserves recovered no and not_sure exclusions", async () => {
    resetRoutingLlmClientCache();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls > 1) throw new Error("fetch failed");
      return gateResponse({ a: "no", b: "not_sure", d: "no" });
    }) as typeof fetch;
    const papers = [paper("a"), paper("b"), paper("c"), paper("d")];

    const result = await applyBiorxivGate(papers);

    assert.equal(calls, 2);
    assert.equal(result.usedFallback, false);
    assert.deepEqual(result.papers, [papers[2]]);
  });

  test("applies successful split verdicts despite a failed sub-batch", async () => {
    resetRoutingLlmClientCache();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify(chatCompletion('{"results":')), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (calls === 2) return gateResponse({ a: "no" });
      throw new Error("fetch failed");
    }) as typeof fetch;
    const papers = [paper("a"), paper("b")];

    const result = await applyBiorxivGate(papers);

    assert.equal(calls, 3);
    assert.equal(result.usedFallback, false);
    assert.deepEqual(result.papers, [papers[1]]);
  });

  test("outer fail-open returns all keyword candidates when the classifier throws", async () => {
    resetRoutingLlmClientCache();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("Unexpected fetch");
    }) as typeof fetch;
    const model = process.env.ROUTING_LLM_MODEL;
    delete process.env.ROUTING_LLM_MODEL;
    try {
      const papers = [paper("a"), paper("b")];
      const result = await applyBiorxivGate(papers);

      assert.equal(result.usedFallback, true);
      assert.equal(result.papers, papers);
      assert.match(result.fallbackReason ?? "", /ROUTING_LLM_MODEL is not set/);
      assert.equal(result.fineScreen, undefined);
      assert.equal(calls, 0);
    } finally {
      process.env.ROUTING_LLM_MODEL = model;
    }
  });

  test("empty candidates are a no-op", async () => {
    resetRoutingLlmClientCache();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("Unexpected fetch");
    }) as typeof fetch;
    const papers: Paper[] = [];

    const result = await applyBiorxivGate(papers);

    assert.deepEqual(result, { papers, usedFallback: false });
    assert.equal(result.papers, papers);
    assert.equal(calls, 0);
  });
});
