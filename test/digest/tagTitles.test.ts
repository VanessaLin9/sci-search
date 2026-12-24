import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { resetDigestLlmClientCache } from "../../src/digest/digestLlmClient.js";
import { tagTitlesWithLlm } from "../../src/digest/tagTitles.js";
import type { ClassifiedPaper, SourceScope } from "../../src/types.js";
import { installPipelineTestEnv } from "../helpers/pipelineTestEnv.js";

function paper(id: string, title: string, overrides: Partial<ClassifiedPaper> = {}): ClassifiedPaper {
  return {
    id,
    title,
    journal: "Test Journal",
    publishedDate: "2026-08-01",
    url: `https://example.test/${id}`,
    sourceId: "science",
    matchedKeywords: [],
    section: "other",
    ...overrides,
  };
}

function chatCompletion(content: string): ChatCompletion {
  return {
    id: "chatcmpl-tagging-test",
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
    usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60 },
  };
}

function jsonOk(content: string): Response {
  return new Response(JSON.stringify(chatCompletion(content)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const scopeBySourceId = new Map<string, SourceScope>([["science", "broad-science"]]);

let originalFetch: typeof fetch;

before(() => {
  installPipelineTestEnv();
  originalFetch = globalThis.fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  resetDigestLlmClientCache();
});

describe("tagTitlesWithLlm partial salvage", () => {
  test("keeps valid tagging rows when one item is malformed", async () => {
    resetDigestLlmClientCache();
    globalThis.fetch = (async () =>
      jsonOk(
        JSON.stringify({
          results: [
            { id: "p1", digest_line: "line-a" },
            { id: "p2", digest_line: 99 },
            { id: "p3", digest_line: "line-b" },
          ],
        }),
      )) as typeof fetch;

    const result = await tagTitlesWithLlm({
      papers: [paper("p1", "Alpha"), paper("p2", "Beta"), paper("p3", "Gamma")],
      scopeBySourceId,
    });

    assert.equal(result.lineById.get("p1"), "line-a");
    assert.equal(result.llmTaggedIds.has("p1"), true);
    assert.equal(result.llmTaggedIds.has("p2"), false);
    assert.equal(result.lineById.get("p2"), "line-b"); // keyword fallback for section=other
    assert.equal(result.lineById.get("p3"), "line-b");
    assert.equal(result.llmTaggedIds.has("p3"), true);
    assert.equal(result.stats.llmTagged, 2);
    assert.equal(result.stats.fallback, 1);
  });

  test("whole-batch malformed JSON falls back to keywords", async () => {
    resetDigestLlmClientCache();
    globalThis.fetch = (async () => jsonOk("not json")) as typeof fetch;

    const result = await tagTitlesWithLlm({
      papers: [paper("p1", "Alpha"), paper("p2", "Beta")],
      scopeBySourceId,
    });

    assert.equal(result.llmTaggedIds.size, 0);
    assert.equal(result.stats.llmTagged, 0);
    assert.equal(result.stats.fallback, 2);
    assert.equal(result.lineById.get("p1"), "line-b");
    assert.equal(result.lineById.get("p2"), "line-b");
  });

  test("does not apply one paper's tagging result to another paper", async () => {
    resetDigestLlmClientCache();
    globalThis.fetch = (async () =>
      jsonOk(
        JSON.stringify({
          results: [
            { id: "p2", digest_line: "line-a" },
            { id: "ghost", title: "Alpha", digest_line: "skip" },
          ],
        }),
      )) as typeof fetch;

    const result = await tagTitlesWithLlm({
      papers: [paper("p1", "Alpha"), paper("p2", "Beta")],
      scopeBySourceId,
    });

    assert.equal(result.lineById.get("p2"), "line-a");
    assert.equal(result.llmTaggedIds.has("p2"), true);
    assert.equal(result.llmTaggedIds.has("p1"), false);
    assert.equal(result.lineById.get("p1"), "line-b");
  });
});
